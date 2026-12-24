/**
 * Certificates of several kinds, sessions and user tokens with the SecurityPolicies that use
 * ephemeral keys (OPC 10000-6 §6.8, OPC 10000-4 §6.1.8, §7.40.2.5 and §7.41).
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  ActivateSessionRequest,
  ActivateSessionResponse,
  ApplicationDescription,
  CERTIFICATE_KEY_TYPES,
  ChannelSecurity,
  createDefaultCertificateStore,
  createEphemeralKeyError,
  createEphemeralKeyResponse,
  createServerSignature,
  CreateSessionRequest,
  CreateSessionResponse,
  createSessionNonce,
  EndpointDescription,
  ExtensionObject,
  findSecurityPolicy,
  getRequestedKeyPolicyUri,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  NodeId,
  ResponseHeader,
  SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
  StatusCode,
  UserNameIdentityToken,
  UserTokenPolicy,
  UserTokenTypeEnum,
  verifyClientSignature,
} from 'opcjs-base'
import type {
  ApplicationIdentity,
  CertificateKeyType,
  ICertificateStore,
  IOpcType,
  ISecureChannel,
  SessionNonces,
} from 'opcjs-base'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { createChannelSecurity, selectSecuredEndpoint } from '../src/endpointSecurity.js'
import { OwnIdentities } from '../src/ownIdentities.js'
import { SessionService } from '../src/services/sessionService.js'
import { Session } from '../src/sessions/session.js'
import { selectTokenPolicy } from '../src/sessions/userTokenProtection.js'
import { UserIdentity } from '../src/userIdentity.js'

const { Sign, SignAndEncrypt } = MessageSecurityModeEnum
const URL = 'wss://localhost:4840/opcua'
const CASES: { uri: string; keyType: CertificateKeyType }[] = [
  { uri: SECURITY_POLICY_RSA_DH_AESGCM_URI, keyType: 'rsa' },
  { uri: SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI, keyType: 'curve25519' },
  { uri: SECURITY_POLICY_ECC_NISTP256_AESGCM_URI, keyType: 'nistP256' },
  { uri: SECURITY_POLICY_ECC_NISTP384_AESGCM_URI, keyType: 'nistP384' },
]
/** An EccEncryptedSecret starts with the NodeId of its DataType, i=17546, and EncodingMask 1. */
const ECC_SECRET_START = [0x01, 0x00, 0x8a, 0x44, 0x01]

const directories: string[] = []
const clients = {} as Record<CertificateKeyType, ApplicationIdentity>
const servers = {} as Record<CertificateKeyType, ApplicationIdentity>
let clientStore: ICertificateStore

async function createStore(): Promise<ICertificateStore> {
  const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-client-test-'))
  directories.push(pkiBaseDir)
  return createDefaultCertificateStore({ pkiBaseDir })
}

beforeAll(async () => {
  clientStore = await createStore()
  const serverStore = await createStore()
  for (const keyType of CERTIFICATE_KEY_TYPES) {
    await clientStore.generateOwn({ applicationUri: 'urn:test:client', commonName: 'test' }, keyType)
    await serverStore.generateOwn({ applicationUri: 'urn:test:server', commonName: 'test' }, keyType)
    clients[keyType] = (await loadApplicationIdentity(clientStore, keyType))!
    servers[keyType] = (await loadApplicationIdentity(serverStore, keyType))!
    await clientStore.addTrusted(servers[keyType].certificate)
  }
}, 60_000)

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

function makeEndpoint(
  securityPolicyUri: string,
  keyType: CertificateKeyType,
  securityLevel = 0,
  securityMode = SignAndEncrypt,
): EndpointDescription {
  const endpoint = new EndpointDescription()
  endpoint.endpointUrl = URL
  endpoint.securityMode = securityMode
  endpoint.securityPolicyUri = securityPolicyUri
  endpoint.securityLevel = securityLevel
  endpoint.serverCertificate = servers[keyType].certificate
  endpoint.server = new ApplicationDescription()
  endpoint.server.applicationUri = 'urn:test:server'
  return endpoint
}

function makeTokenPolicy(securityPolicyUri: string | null): UserTokenPolicy {
  const tokenPolicy = new UserTokenPolicy()
  tokenPolicy.policyId = 'username'
  tokenPolicy.tokenType = UserTokenTypeEnum.UserName
  tokenPolicy.securityPolicyUri = securityPolicyUri
  return tokenPolicy
}

describe('the certificate of the client', () => {
  it.each(CASES)('for $uri has the key type $keyType', async ({ uri, keyType }) => {
    const identities = await OwnIdentities.load(undefined, clientStore)

    const security = await createChannelSecurity(
      makeEndpoint(uri, keyType),
      URL,
      undefined,
      clientStore,
      identities,
    )

    expect(security.certificates?.local.certificate).toEqual(clients[keyType].certificate)
  })

  it('limits the endpoints that are selected automatically', async () => {
    const endpoints = [
      makeEndpoint(SECURITY_POLICY_BASIC256SHA256_URI, 'rsa', 1),
      makeEndpoint(SECURITY_POLICY_AES256_SHA256_RSAPSS_URI, 'rsa', 2),
      makeEndpoint(SECURITY_POLICY_ECC_NISTP384_AESGCM_URI, 'nistP384', 3),
      // Not usable: the certificate of the server has another curve than the policy demands.
      makeEndpoint(SECURITY_POLICY_ECC_NISTP256_AESGCM_URI, 'nistP384', 4),
    ]
    const rsaStore = await createStore()
    await rsaStore.generateOwn({ applicationUri: 'urn:test:client', commonName: 'test' })
    const select = async (store: ICertificateStore) =>
      selectSecuredEndpoint(endpoints, URL, undefined, await OwnIdentities.load(undefined, store))

    expect(await select(clientStore)).toBe(endpoints[2])
    expect(await select(rsaStore)).toBe(endpoints[1])
  }, 30_000)

  it('can be configured instead of using the store', async () => {
    // Layout of FileSystemCertificateStore, whose keys cannot be exported.
    const readKey = async (name: string) =>
      new Uint8Array(await readFile(path.join(directories[0], 'own', 'private', `${name}.key`)))
    const policy = findSecurityPolicy(SECURITY_POLICY_ECC_NISTP256_AESGCM_URI)!
    const rsaPolicy = findSecurityPolicy(SECURITY_POLICY_AES256_SHA256_RSAPSS_URI)!

    const identities = await OwnIdentities.load(
      {
        applicationInstanceCertificate: clients.rsa.certificate,
        privateKey: await readKey('own'),
        additionalCertificates: [
          {
            certificate: clients.nistP256.certificate,
            privateKey: await readKey('own-nistP256'),
          },
        ],
      },
      clientStore,
    )

    expect(identities.getFor(policy).certificate).toEqual(clients.nistP256.certificate)
    expect(identities.getFor(rsaPolicy).certificate).toEqual(clients.rsa.certificate)
    expect(() =>
      identities.getFor(findSecurityPolicy(SECURITY_POLICY_ECC_NISTP384_AESGCM_URI)!),
    ).toThrow("'nistP384'")
  })

  describe('that cannot be read', () => {
    let store: ICertificateStore

    beforeAll(async () => {
      store = await createStore()
      const subject = { applicationUri: 'urn:test:client', commonName: 'test' }
      await store.generateOwn(subject)
      await store.generateOwn(subject, 'nistP384')
      await store.addTrusted(servers.rsa.certificate)
      await store.addTrusted(servers.nistP384.certificate)
      const keyFile = path.join(directories.at(-1)!, 'own', 'private', 'own-nistP384.key')
      await writeFile(keyFile, new Uint8Array([1, 2, 3]))
    }, 30_000)

    it('does not prevent the use of the others', async () => {
      const endpoints = [
        makeEndpoint(SECURITY_POLICY_AES256_SHA256_RSAPSS_URI, 'rsa', 1),
        makeEndpoint(SECURITY_POLICY_ECC_NISTP384_AESGCM_URI, 'nistP384', 2),
      ]

      const identities = await OwnIdentities.load(undefined, store)

      const selected = selectSecuredEndpoint(endpoints, URL, undefined, identities)
      expect(selected).toBe(endpoints[0])
      const security = await createChannelSecurity(selected, URL, undefined, store, identities)
      const own = await loadApplicationIdentity(store)
      expect(security.certificates?.local.certificate).toEqual(own?.certificate)
    })

    it('is reported if a SecurityPolicy needs it', async () => {
      const endpoint = makeEndpoint(SECURITY_POLICY_ECC_NISTP384_AESGCM_URI, 'nistP384')

      const identities = await OwnIdentities.load(undefined, store)

      await expect(
        createChannelSecurity(endpoint, URL, undefined, store, identities),
      ).rejects.toMatchObject({
        message: expect.stringContaining("'nistP384' cannot be read") as string,
        cause: expect.anything() as unknown,
      })
      expect(() => selectSecuredEndpoint([endpoint], URL, undefined, identities)).toThrow(
        "cannot be read: 'nistP384'",
      )
    })
  })

  it('is generated in the default store if the selected endpoint needs it', async () => {
    const generateOwn = vi.fn(async () => undefined)
    const store = { getOwn: async () => null, generateOwn } as unknown as ICertificateStore
    const configuration = ConfigurationClient.getSimple('test', 'test')
    const client = new Client(URL, configuration, UserIdentity.newAnonymous())
    type Internals = {
      certificateStore?: ICertificateStore
      ensureCertificateFor(endpoint: EndpointDescription, store: ICertificateStore): Promise<void>
    }
    const internals = client as unknown as Internals
    const endpoint = makeEndpoint(SECURITY_POLICY_ECC_NISTP256_AESGCM_URI, 'nistP256')

    await internals.ensureCertificateFor(endpoint, store)
    expect(generateOwn).not.toHaveBeenCalled()

    internals.certificateStore = store
    await internals.ensureCertificateFor(endpoint, store)
    expect(generateOwn).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'nistP256')
  })
})

describe('selectTokenPolicy (OPC 10000-4 §7.41)', () => {
  it('prefers a policy with the same kind of key as the channel', () => {
    const select = (uri: string, keyType: CertificateKeyType) => {
      const endpoint = makeEndpoint(uri, keyType)
      endpoint.userIdentityTokens = [
        makeTokenPolicy(SECURITY_POLICY_ECC_NISTP384_AESGCM_URI),
        makeTokenPolicy(SECURITY_POLICY_BASIC256SHA256_URI),
        makeTokenPolicy(SECURITY_POLICY_ECC_NISTP256_AESGCM_URI),
      ]
      return selectTokenPolicy(endpoint, UserTokenTypeEnum.UserName)?.securityPolicyUri
    }

    expect(select(SECURITY_POLICY_ECC_NISTP256_AESGCM_URI, 'nistP256')).toBe(
      SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
    )
    expect(select(SECURITY_POLICY_RSA_DH_AESGCM_URI, 'rsa')).toBe(SECURITY_POLICY_BASIC256SHA256_URI)
  })

  it('returns nothing for an unsupported type of token', () => {
    const endpoint = makeEndpoint(SECURITY_POLICY_RSA_DH_AESGCM_URI, 'rsa')
    endpoint.userIdentityTokens = [makeTokenPolicy(null)]

    expect(selectTokenPolicy(endpoint, UserTokenTypeEnum.Certificate)).toBeUndefined()
  })
})

describe.each(CASES)('sessions with $uri', ({ uri, keyType }) => {
  const policy = findSecurityPolicy(uri)!

  /** Both ends of a channel after an exchange of OpenSecureChannel messages. */
  async function openChannel(mode: MessageSecurityModeEnum) {
    const [client, server] = [clients[keyType], servers[keyType]]
    const clientSide = new ChannelSecurity(policy, mode, {
      local: client,
      remoteCertificate: server.certificate,
    })
    const serverSide = new ChannelSecurity(policy, mode, {
      local: server,
      remoteCertificate: client.certificate,
    })
    const position = { tokenId: 0, lastSequenceNumber: 0 }
    const headers = () => new Uint8Array(16)
    const clientMessages = await clientSide.getAsymmetricSecurity()
    const serverMessages = await serverSide.getAsymmetricSecurity()
    const request = await clientMessages.secure(headers(), createSessionNonce(), position)
    await serverMessages.open(request, 16, position)
    const response = await serverMessages.secure(headers(), createSessionNonce(), position)
    await clientMessages.open(response, 16, position)
    return { clientSide, serverSide }
  }

  type KeyResponse = 'key' | 'error' | 'foreign key' | 'nothing'
  type Activation = { token: UserNameIdentityToken; isSignatureValid: boolean }

  /**
   * Creates a session on a simulated server.
   *
   * @param keyResponses - What the server answers to each request for an ephemeral key; afterwards
   *   it always provides one.
   */
  async function createSession(keyResponses: KeyResponse[] = [], mode = SignAndEncrypt) {
    const server = servers[keyType]
    const { clientSide, serverSide } = await openChannel(mode)
    const nonces: SessionNonces = {
      clientNonce: new Uint8Array(0),
      serverNonce: new Uint8Array(0),
    }
    const activations: Activation[] = []
    const requestedPolicies: (string | undefined)[] = []
    const endpoint = makeEndpoint(uri, keyType, 0, mode)
    endpoint.userIdentityTokens = [makeTokenPolicy(null)]

    const createHeader = async (): Promise<ResponseHeader> => {
      const { publicKey } = await policy.enhancements!.keyExchange.generateKeyPair()
      const foreignSigner = clients[keyType]
      const header = new ResponseHeader()
      header.serviceResult = StatusCode.Good
      const additionalHeaders: Record<KeyResponse, () => ExtensionObject | Promise<ExtensionObject>> = {
        key: () => createEphemeralKeyResponse(policy, server, publicKey),
        'foreign key': () => createEphemeralKeyResponse(policy, foreignSigner, publicKey),
        error: () => createEphemeralKeyError(StatusCode.BadSecurityPolicyRejected),
        nothing: () => ExtensionObject.newEmpty(),
      }
      header.additionalHeader = await additionalHeaders[keyResponses.shift() ?? 'key']()
      return header
    }
    const respondTo = async (request: IOpcType): Promise<IOpcType> => {
      const { requestHeader } = request as CreateSessionRequest
      requestedPolicies.push(getRequestedKeyPolicyUri(requestHeader.additionalHeader))
      if (request instanceof CreateSessionRequest) {
        nonces.clientNonce = request.clientNonce!
        nonces.serverNonce = createSessionNonce()
        const response = new CreateSessionResponse()
        response.responseHeader = await createHeader()
        response.sessionId = NodeId.newNumeric(0, 1)
        response.authenticationToken = NodeId.newNumeric(0, 2)
        response.serverCertificate = server.certificate
        response.serverNonce = nonces.serverNonce
        response.serverEndpoints = [endpoint]
        response.serverSignature = await createServerSignature(serverSide, nonces)
        return response
      }
      const { clientSignature, userIdentityToken } = request as ActivateSessionRequest
      activations.push({
        token: userIdentityToken.data as UserNameIdentityToken,
        isSignatureValid: await verifyClientSignature(
          serverSide,
          clientSignature,
          server.certificate,
          nonces,
        ),
      })
      nonces.serverNonce = createSessionNonce()
      const response = new ActivateSessionResponse()
      response.responseHeader = await createHeader()
      response.serverNonce = nonces.serverNonce
      return response
    }
    const channel: ISecureChannel = {
      getSecurityPolicy: () => uri,
      getSecurityMode: () => mode,
      getSecurity: () => clientSide,
      getEndpointUrl: () => URL,
      issueServiceRequest: respondTo,
    }
    const service = new SessionService(
      NodeId.newTwoByte(0),
      channel,
      ConfigurationClient.getSimple('test', 'test'),
    )
    const created = await service.createSession(clients[keyType].certificate)
    const session = new Session(
      created.sessionId,
      created.authToken,
      created.endpoint,
      service,
      created.activationData,
    )
    return { session, activations, requestedPolicies }
  }
  const login = UserIdentity.newWithUserName('user', 'secret')

  it('verify the server and sign for the channel, also when activated again', async () => {
    const { session, activations } = await createSession([], Sign)

    await session.activateSession(login)
    await session.activateSession(login)

    expect(activations.map(({ isSignatureValid }) => isSignatureValid)).toEqual([true, true])
  })

  it('encrypt every password with a new key of the server', async () => {
    const { session, activations, requestedPolicies } = await createSession()

    await session.activateSession(login)
    await session.activateSession(login)

    expect(requestedPolicies).toEqual([uri, uri, uri])
    const secrets = activations.map(({ token }) => token.password!)
    for (const [index, { token }] of activations.entries()) {
      expect([...secrets[index].slice(0, 5)]).toEqual(ECC_SECRET_START)
      expect(Buffer.from(secrets[index]).includes('secret')).toBe(false)
      // OPC 10000-4 Table 188.
      expect(token.encryptionAlgorithm ?? null).toBeNull()
    }
    expect(secrets[0]).not.toEqual(secrets[1])
  })

  it.each<KeyResponse>(['error', 'foreign key', 'nothing'])(
    'send no password if the server answers with: %s',
    async (keyResponse) => {
      const { session, activations } = await createSession([keyResponse])

      await expect(session.activateSession(login)).rejects.toThrow('no ephemeral key')

      expect(activations).toHaveLength(0)
    },
  )

  it('do not use a key twice', async () => {
    const { session, activations } = await createSession(['key', 'nothing'])
    await session.activateSession(login)

    await expect(session.activateSession(login)).rejects.toThrow('no ephemeral key')

    expect(activations).toHaveLength(1)
  })
})
