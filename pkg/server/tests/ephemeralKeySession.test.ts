/**
 * Endpoints, channels and sessions with the SecurityPolicies that use ephemeral keys
 * (OPC 10000-6 §6.8, OPC 10000-4 §5.7.2, §5.7.3 and §6.1.8).
 */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  ActivateSessionRequest,
  AnonymousIdentityToken,
  ApplicationDescription,
  ChannelSecurity,
  createClientSignature,
  createDefaultCertificateStore,
  createEphemeralKeyRequest,
  CreateSessionRequest,
  createSessionNonce,
  ExtensionObject,
  findSecurityPolicy,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  NodeId,
  readEphemeralKey,
  RequestHeader,
  SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
  SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  SECURITY_POLICY_NONE_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
  StatusCode,
  verifyServerSignature,
} from 'opcjs-base'
import type {
  ActivateSessionResponse,
  ApplicationIdentity,
  CertificateKeyType,
  ICertificateStore,
  SecurityPolicy,
  ServiceFault,
} from 'opcjs-base'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { createSecurityNegotiator } from '../src/secureChannel/securityNegotiator.js'
import { makeEndpointDescriptions } from '../src/services/endpointDescriptions.js'
import { SessionService } from '../src/services/sessionService.js'
import { SessionManager } from '../src/sessions/sessionManager.js'

const ENDPOINT_URL = 'opc.wss://localhost:4840/opcua'
const CLIENT_URI = 'urn:test:client'
const CHUNK_POSITION = { tokenId: 0, lastSequenceNumber: 0 }
const CASES: { uri: string; keyType: CertificateKeyType }[] = [
  { uri: SECURITY_POLICY_RSA_DH_AESGCM_URI, keyType: 'rsa' },
  { uri: SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI, keyType: 'curve25519' },
  { uri: SECURITY_POLICY_ECC_NISTP256_AESGCM_URI, keyType: 'nistP256' },
  { uri: SECURITY_POLICY_ECC_NISTP384_AESGCM_URI, keyType: 'nistP384' },
]

const directories: string[] = []

async function createStore(
  applicationUri: string,
  ...keyTypes: CertificateKeyType[]
): Promise<ICertificateStore> {
  const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-server-test-'))
  directories.push(pkiBaseDir)
  const store = await createDefaultCertificateStore({ pkiBaseDir })
  for (const keyType of keyTypes) {
    await store.generateOwn({ applicationUri, commonName: 'test' }, keyType)
  }
  return store
}

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

describe.each(CASES)('$keyType: $uri', ({ uri, keyType }) => {
  const policy = findSecurityPolicy(uri)!
  let serverStore: ICertificateStore
  let client: ApplicationIdentity
  let server: ApplicationIdentity
  let config: ConfigurationServer
  let manager: SessionManager
  let service: SessionService

  beforeAll(async () => {
    serverStore = await createStore('urn:test:server', keyType)
    server = (await loadApplicationIdentity(serverStore, keyType))!
    client = (await loadApplicationIdentity(await createStore(CLIENT_URI, keyType), keyType))!
    await serverStore.addTrusted(client.certificate)
  }, 60_000)

  beforeEach(() => {
    config = ConfigurationServer.fromOptions({
      productName: 'TestServer',
      certificateStore: serverStore,
    })
    manager = new SessionManager(config)
    service = new SessionService(manager, config, [ENDPOINT_URL])
    return () => manager.closeAllSessions()
  })

  /** Both ends of a channel after an exchange of OpenSecureChannel messages. */
  async function openChannel(id: number, mode = MessageSecurityModeEnum.SignAndEncrypt) {
    const create = (local: ApplicationIdentity, remote: ApplicationIdentity) =>
      new ChannelSecurity(policy, mode, { local, remoteCertificate: remote.certificate })
    const [clientSide, serverSide] = [create(client, server), create(server, client)]
    const clientMessages = await clientSide.getAsymmetricSecurity()
    const serverMessages = await serverSide.getAsymmetricSecurity()
    const headers = () => new Uint8Array(16)
    const request = await clientMessages.secure(headers(), createSessionNonce(), CHUNK_POSITION)
    await serverMessages.open(request, 16, CHUNK_POSITION)
    const response = await serverMessages.secure(headers(), createSessionNonce(), CHUNK_POSITION)
    await clientMessages.open(response, 16, CHUNK_POSITION)
    return { id, clientSide, serverSide }
  }
  type Channel = Awaited<ReturnType<typeof openChannel>>

  function makeHeader(keyPolicy?: SecurityPolicy, authenticationToken = new NodeId()): RequestHeader {
    const header = new RequestHeader()
    header.authenticationToken = authenticationToken
    header.requestHandle = 1
    header.additionalHeader = keyPolicy
      ? createEphemeralKeyRequest(keyPolicy)
      : ExtensionObject.newEmpty()
    return header
  }

  async function createSession({ id, serverSide }: Channel, keyPolicy?: SecurityPolicy) {
    const request = new CreateSessionRequest()
    request.requestHeader = makeHeader(keyPolicy)
    request.clientDescription = new ApplicationDescription()
    request.clientDescription.applicationUri = CLIENT_URI
    request.clientCertificate = client.certificate
    request.clientNonce = createSessionNonce()
    request.requestedSessionTimeout = 60_000
    const response = await service.createSession(request, id, serverSide)
    return {
      response,
      token: response.authenticationToken,
      nonces: { clientNonce: request.clientNonce, serverNonce: response.serverNonce! },
    }
  }

  async function activate(
    { id, clientSide, serverSide }: Channel,
    token: NodeId,
    nonces: { clientNonce: Uint8Array; serverNonce: Uint8Array },
    keyPolicy?: SecurityPolicy,
  ): Promise<ActivateSessionResponse | ServiceFault> {
    const request = new ActivateSessionRequest()
    request.requestHeader = makeHeader(keyPolicy, token)
    request.clientSignature = await createClientSignature(clientSide, nonces)
    const identityToken = new AnonymousIdentityToken()
    identityToken.policyId = 'anonymous'
    request.userIdentityToken = ExtensionObject.newBinary(identityToken)
    return service.activateSession(request, id, serverSide)
  }

  it('is offered with the certificate for its kind of key', async () => {
    const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])

    const offered = endpoints.filter((endpoint) => endpoint.securityPolicyUri === uri)
    expect(offered.map((endpoint) => endpoint.securityMode)).toEqual([
      MessageSecurityModeEnum.Sign,
      MessageSecurityModeEnum.SignAndEncrypt,
    ])
    for (const endpoint of offered) {
      expect(endpoint.serverCertificate).toEqual(server.certificate)
    }
    if (keyType !== 'rsa') {
      expect(new Set(endpoints.map((endpoint) => endpoint.securityPolicyUri))).toEqual(
        new Set([SECURITY_POLICY_NONE_URI, uri]),
      )
    }
  })

  it('is negotiated for trusted clients only', async () => {
    const negotiate = createSecurityNegotiator(config)
    const { clientSide } = await openChannel(1)
    const header = await clientSide.createSecurityHeader()

    const security = await negotiate(header)
    expect(security.policy).toBe(policy)
    expect(security.certificates?.local.certificate).toEqual(server.certificate)

    const thumbprint = createHash('sha1').update(client.certificate).digest('hex')
    await serverStore.removeTrusted(thumbprint)
    try {
      await expect(negotiate(header)).rejects.toMatchObject({
        statusCode: StatusCode.BadSecurityChecksFailed,
      })
    } finally {
      await serverStore.addTrusted(client.certificate)
    }
  })

  it('is rejected without a certificate for its kind of key', async () => {
    const otherKeyType = keyType === 'nistP256' ? 'nistP384' : 'nistP256'
    config.certificateStore = await createStore('urn:test:server', otherKeyType)
    const { clientSide } = await openChannel(1)

    await expect(
      createSecurityNegotiator(config)(await clientSide.createSecurityHeader()),
    ).rejects.toMatchObject({ statusCode: StatusCode.BadSecurityPolicyRejected })
  })

  it('binds the signatures of a session to its channel', async () => {
    const channel = await openChannel(1)
    const { response, token, nonces } = await createSession(channel)
    const isValid = ({ clientSide }: Channel) =>
      verifyServerSignature(clientSide, response.serverSignature, client.certificate, nonces)

    expect(await isValid(channel)).toBe(true)
    expect(await isValid(await openChannel(2))).toBe(false)

    const stolen = { ...(await openChannel(3)), id: channel.id, serverSide: channel.serverSide }
    expect((await activate(stolen, token, nonces)).responseHeader.serviceResult).toBe(
      StatusCode.BadApplicationSignatureInvalid,
    )
    expect((await activate(channel, token, nonces)).responseHeader.serviceResult).toBe(
      StatusCode.Good,
    )
  })

  it('moves a session with the original client nonce to another channel', async () => {
    const channel = await openChannel(1)
    const { token, nonces } = await createSession(channel)
    const activated = (await activate(channel, token, nonces)) as ActivateSessionResponse
    const next = { ...nonces, serverNonce: activated.serverNonce! }
    const newChannel = await openChannel(2)

    const withNewNonce = { ...next, clientNonce: createSessionNonce() }
    expect((await activate(newChannel, token, withNewNonce)).responseHeader.serviceResult).toBe(
      StatusCode.BadApplicationSignatureInvalid,
    )
    expect((await activate(newChannel, token, next)).responseHeader.serviceResult).toBe(
      StatusCode.Good,
    )
  })

  it('provides a new signed ephemeral key on every request', async () => {
    const channel = await openChannel(1)
    const { response, token, nonces } = await createSession(channel, policy)
    const activated = await activate(channel, token, nonces, policy)

    const keys = await Promise.all(
      [response, activated].map(({ responseHeader }) =>
        readEphemeralKey(responseHeader.additionalHeader, policy, server.certificate),
      ),
    )

    expect(keys.map((key) => policy.isNonceValid(key))).toEqual([true, true])
    expect(keys[0]).not.toEqual(keys[1])
  })

  it('provides no ephemeral key without request', async () => {
    const { response } = await createSession(await openChannel(1))

    expect(
      await readEphemeralKey(response.responseHeader.additionalHeader, policy, server.certificate),
    ).toBeUndefined()
  })

  it('rejects ephemeral keys for another policy (OPC 10000-6 §6.8.2)', async () => {
    const other = findSecurityPolicy(SECURITY_POLICY_AES256_SHA256_RSAPSS_URI)!
    const channel = await openChannel(1)

    const { response, token, nonces } = await createSession(channel, other)
    await expect(
      readEphemeralKey(response.responseHeader.additionalHeader, policy, server.certificate),
    ).rejects.toMatchObject({ statusCode: StatusCode.BadSecurityPolicyRejected })

    const rejected = await activate(channel, token, nonces, other)
    expect(rejected.responseHeader.serviceResult).toBe(StatusCode.BadSecurityPolicyRejected)
    expect(() => manager.validateSession(token)).toThrow('not been activated')
  })
})
