/**
 * Endpoint selection, server verification and user token protection for secured channels
 * (OPC 10000-4 §5.7.2, §6.1.3, §6.1.8 and §7.40).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  ApplicationDescription,
  ChannelSecurity,
  createDefaultCertificateStore,
  CreateSessionRequest,
  CreateSessionResponse,
  createSessionNonce,
  EndpointDescription,
  findSecurityPolicy,
  IssuedIdentityToken,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  NodeId,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_NONE_URI,
  ServiceError,
  signSessionData,
  StatusCode,
  UserNameIdentityToken,
  UserTokenPolicy,
  UserTokenTypeEnum,
} from 'opcjs-base'
import type { ApplicationIdentity, ICertificateStore, IOpcType, ISecureChannel } from 'opcjs-base'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { IssuerConfiguration } from '../src/configuration/issuerConfiguration.js'
import {
  createChannelSecurity,
  selectSecuredEndpoint,
  verifyDiscoveredEndpoints,
} from '../src/endpointSecurity.js'
import { OwnIdentities } from '../src/ownIdentities.js'
import { SessionService } from '../src/services/sessionService.js'
import { ServerCertificateRejectedError } from '../src/sessions/serverCertificateRejectedError.js'
import { Session } from '../src/sessions/session.js'
import { SessionHandler } from '../src/sessions/sessionHandler.js'
import { protectUserToken } from '../src/sessions/userTokenProtection.js'
import type { TokenProtectionOptions } from '../src/sessions/userTokenProtection.js'
import { UserIdentity } from '../src/userIdentity.js'

const { None, Sign, SignAndEncrypt } = MessageSecurityModeEnum
const URL = 'wss://localhost:4840/opcua'
const BASIC256 = 'http://opcfoundation.org/UA/SecurityPolicy#Basic256'

const directories: string[] = []
let clientStore: ICertificateStore
let clientIdentities: OwnIdentities
let client: ApplicationIdentity
let server: ApplicationIdentity

async function createStore(applicationUri?: string): Promise<ICertificateStore> {
  const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-client-test-'))
  directories.push(pkiBaseDir)
  const store = await createDefaultCertificateStore({ pkiBaseDir })
  if (applicationUri) {
    await store.generateOwn({ applicationUri, commonName: 'test', dnsNames: ['localhost'] })
  }
  return store
}

function makeEndpoint(
  securityMode: MessageSecurityModeEnum,
  securityPolicyUri = SECURITY_POLICY_BASIC256SHA256_URI,
  endpointUrl = 'opc.wss://server:4840/opcua',
): EndpointDescription {
  const endpoint = new EndpointDescription()
  endpoint.endpointUrl = endpointUrl
  endpoint.securityMode = securityMode
  endpoint.securityPolicyUri = securityPolicyUri
  endpoint.securityLevel = 0
  endpoint.serverCertificate = server.certificate
  endpoint.server = new ApplicationDescription()
  endpoint.server.applicationUri = 'urn:test:server'
  return endpoint
}

beforeAll(async () => {
  clientStore = await createStore('urn:test:client')
  client = (await loadApplicationIdentity(clientStore))!
  clientIdentities = await OwnIdentities.load(undefined, clientStore)
  server = (await loadApplicationIdentity(await createStore('urn:test:server')))!
  await clientStore.addTrusted(server.certificate)
}, 60_000)

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('selectSecuredEndpoint', () => {
  it('prefers encryption and skips what the client cannot use', () => {
    const best = makeEndpoint(SignAndEncrypt)
    const endpoints = [
      makeEndpoint(None, SECURITY_POLICY_NONE_URI),
      makeEndpoint(SignAndEncrypt, BASIC256),
      makeEndpoint(SignAndEncrypt, undefined, 'opc.tcp://server:4840'),
      makeEndpoint(Sign),
      best,
    ]

    expect(selectSecuredEndpoint(endpoints, URL, undefined, clientIdentities)).toBe(best)
    expect(selectSecuredEndpoint(endpoints, URL, Sign, clientIdentities)).toBe(endpoints[3])
  })

  it('fails when only unsecured or unsupported endpoints exist', () => {
    const endpoints = [makeEndpoint(None, SECURITY_POLICY_NONE_URI), makeEndpoint(Sign, BASIC256)]

    expect(() => selectSecuredEndpoint(endpoints, URL, undefined, clientIdentities)).toThrow('no endpoint')
  })
})

describe('createChannelSecurity', () => {
  it('uses the certificates of both applications', async () => {
    const security = await createChannelSecurity(makeEndpoint(Sign), URL, undefined, clientStore, clientIdentities)

    expect(security.mode).toBe(Sign)
    expect(security.certificates?.local.certificate).toEqual(client.certificate)
    expect(security.certificates?.remoteCertificate).toEqual(server.certificate)
  })

  it('reports a certificate that was issued for another host, but accepts it', async () => {
    ConfigurationClient.getSimple('test', 'test') // Configures the console logger.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await createChannelSecurity(makeEndpoint(Sign), URL, undefined, clientStore, clientIdentities)
      expect(warn).not.toHaveBeenCalled()

      await createChannelSecurity(makeEndpoint(Sign), 'wss://other/opcua', undefined, clientStore, clientIdentities)
      expect(warn.mock.calls.flat().join(' ')).toContain("host name 'other'")
    } finally {
      warn.mockRestore()
    }
  })

  it('refuses a server that is not trusted', async () => {
    const store = await createStore('urn:test:client')

    await expect(
      createChannelSecurity(makeEndpoint(Sign), URL, undefined, store, clientIdentities),
    ).rejects.toBeInstanceOf(ServerCertificateRejectedError)
  })

  it('refuses unsupported policies, invalid modes and missing certificates', async () => {
    const withoutCertificate = makeEndpoint(Sign)
    withoutCertificate.serverCertificate = null
    const create = (endpoint: EndpointDescription) =>
      createChannelSecurity(endpoint, URL, undefined, clientStore, clientIdentities)

    await expect(create(makeEndpoint(Sign, BASIC256))).rejects.toThrow('not supported')
    await expect(create(makeEndpoint(None))).rejects.toThrow('invalid MessageSecurityMode')
    await expect(create(withoutCertificate)).rejects.toThrow('no server certificate')
  })

  it('explains that a client certificate is needed', async () => {
    const store = await createStore()
    await store.addTrusted(server.certificate)

    const identities = await OwnIdentities.load(undefined, store)

    await expect(
      createChannelSecurity(makeEndpoint(Sign), URL, undefined, store, identities),
    ).rejects.toThrow('requires a client certificate')
  })
})

describe('verifyDiscoveredEndpoints', () => {
  it('detects that an endpoint was removed from the discovery response', () => {
    const all = [makeEndpoint(Sign), makeEndpoint(SignAndEncrypt)]

    expect(() => verifyDiscoveredEndpoints([...all].reverse(), all, undefined)).not.toThrow()
    expect(() => verifyDiscoveredEndpoints(all.slice(0, 1), all, undefined)).toThrow('differ')
  })

  function makeEndpointWithToken(): EndpointDescription {
    const endpoint = makeEndpoint(SignAndEncrypt)
    const tokenPolicy = new UserTokenPolicy()
    tokenPolicy.policyId = 'username'
    tokenPolicy.securityPolicyUri = SECURITY_POLICY_BASIC256SHA256_URI
    endpoint.userIdentityTokens = [tokenPolicy]
    return endpoint
  }

  it.each<[string, (endpoint: EndpointDescription) => void]>([
    ['application URI', (e) => { e.server.applicationUri = 'urn:other' }],
    ['path', (e) => { e.endpointUrl = 'opc.wss://server:4840/other' }],
    ['protocol', (e) => { e.endpointUrl = 'opc.ws://server:4840/opcua' }],
    ['security mode', (e) => { e.securityMode = Sign }],
    ['security policy', (e) => { e.securityPolicyUri = BASIC256 }],
    ['security level', (e) => { e.securityLevel = 1 }],
    ['user token policy', (e) => {
      e.userIdentityTokens![0].securityPolicyUri = SECURITY_POLICY_NONE_URI
    }],
  ])('detects a changed %s', (_name, change) => {
    const changed = makeEndpointWithToken()
    change(changed)

    expect(() =>
      verifyDiscoveredEndpoints([changed], [makeEndpointWithToken()], undefined),
    ).toThrow('differ')
  })

  it('tolerates another host name for the same server', () => {
    const renamed = makeEndpointWithToken()
    renamed.endpointUrl = 'opc.wss://192.0.2.1:14840/opcua'

    expect(() =>
      verifyDiscoveredEndpoints([renamed], [makeEndpointWithToken()], undefined),
    ).not.toThrow()
  })
})

describe('SessionHandler.createNewSession', () => {
  it('closes the session if its endpoints differ from the discovered ones', async () => {
    const channel: ISecureChannel = {
      getSecurityPolicy: () => SECURITY_POLICY_NONE_URI,
      getSecurityMode: () => None,
      getSecurity: () => ChannelSecurity.none,
      getEndpointUrl: () => URL,
      issueServiceRequest: vi.fn(),
    }
    const configuration = ConfigurationClient.getSimple('test', 'test')
    const handler = new SessionHandler(channel, configuration, clientStore, [makeEndpoint(Sign)])
    const service = {
      createSession: async () => ({
        sessionId: 1,
        authToken: NodeId.newNumeric(0, 2),
        endpoint: makeEndpoint(Sign),
        serverEndpoints: [makeEndpoint(Sign), makeEndpoint(SignAndEncrypt)],
        activationData: {},
      }),
      recreate: () => service,
      activateSession: vi.fn(),
      closeUnusedSession: vi.fn(async () => undefined),
    }
    Object.assign(handler, { sessionServices: service })

    await expect(handler.createNewSession(UserIdentity.newAnonymous())).rejects.toThrow('differ')

    expect(service.closeUnusedSession).toHaveBeenCalledOnce()
    expect(service.activateSession).not.toHaveBeenCalled()
  })
})

describe('SessionService.createSession on a secured channel', () => {
  /** Lets a simulated server answer CreateSession; `manipulate` changes the correct response. */
  async function createSession(
    manipulate: (response: CreateSessionResponse) => void = () => undefined,
  ) {
    const policy = findSecurityPolicy(SECURITY_POLICY_BASIC256SHA256_URI)!
    const clientSide = new ChannelSecurity(policy, SignAndEncrypt, {
      local: client,
      remoteCertificate: server.certificate,
    })
    const serverSide = new ChannelSecurity(policy, SignAndEncrypt, {
      local: server,
      remoteCertificate: client.certificate,
    })
    const channel: ISecureChannel = {
      getSecurityPolicy: () => policy.uri,
      getSecurityMode: () => SignAndEncrypt,
      getSecurity: () => clientSide,
      getEndpointUrl: () => URL,
      issueServiceRequest: async (request: IOpcType) => {
        const response = new CreateSessionResponse()
        response.sessionId = NodeId.newNumeric(0, 1)
        response.authenticationToken = NodeId.newNumeric(0, 2)
        response.serverCertificate = server.certificate
        response.serverNonce = createSessionNonce()
        response.serverEndpoints = [makeEndpoint(SignAndEncrypt)]
        response.serverSignature = await signSessionData(
          serverSide,
          (request as CreateSessionRequest).clientNonce!,
        )
        manipulate(response)
        return response
      },
    }
    const service = new SessionService(NodeId.newTwoByte(0), channel, {
      applicationUri: 'urn:test:client',
      productUri: 'urn:test',
      productName: 'test',
      applicationName: 'test',
    } as unknown as ConstructorParameters<typeof SessionService>[2])
    return service.createSession(client.certificate)
  }

  it('returns the nonce to sign when the server proved its identity', async () => {
    expect((await createSession()).activationData.serverNonce).toHaveLength(32)
  })

  it.each<[string, (response: CreateSessionResponse) => void, string]>([
    ['certificate', (r) => { r.serverCertificate = client.certificate }, 'certificate'],
    ['signature', (r) => { r.serverSignature.signature![0] ^= 1 }, 'signature'],
    ['nonce', (r) => { r.serverNonce = new Uint8Array(8) }, 'nonce'],
  ])('rejects a wrong server %s', async (_name, manipulate, message) => {
    await expect(createSession(manipulate)).rejects.toThrow(message)
  })
})

describe('Session.activateSession with a password', () => {
  /** Activates a session on a server that answers the attempts with `results`. */
  async function activate(password: string, ...results: (Error | undefined)[]) {
    const endpoint = makeEndpoint(SignAndEncrypt)
    const tokenPolicy = new UserTokenPolicy()
    tokenPolicy.tokenType = UserTokenTypeEnum.UserName
    endpoint.userIdentityTokens = [tokenPolicy]
    const attempts: { algorithm: string | null | undefined; password: Uint8Array | null }[] = []
    const service = {
      activateSession: async (token: UserNameIdentityToken) => {
        attempts.push({ algorithm: token.encryptionAlgorithm, password: token.password })
        const result = results[attempts.length - 1]
        if (result) {
          throw result
        }
        return { serverNonce: createSessionNonce() }
      },
      getLocalIdentity: () => client,
    }
    const session = new Session(
      1,
      NodeId.newNumeric(0, 2),
      endpoint,
      service as unknown as SessionService,
      { serverNonce: createSessionNonce() },
    )
    const outcome = await session
      .activateSession(UserIdentity.newWithUserName('user', password))
      .then(
        () => 'activated',
        (error: unknown) => error,
      )
    return { outcome, attempts }
  }
  const invalid = new ServiceError('invalid', StatusCode.BadIdentityTokenInvalid)
  const rejected = new ServiceError('rejected', StatusCode.BadIdentityTokenRejected)
  const longPassword = 'x'.repeat(65)

  it('names the algorithm of a long password', async () => {
    const { outcome, attempts } = await activate(longPassword)

    expect(outcome).toBe('activated')
    expect(attempts.map(({ algorithm }) => algorithm)).toEqual([
      'http://www.w3.org/2001/04/xmlenc#rsa-oaep',
    ])
  })

  it('omits the algorithm for servers that do not understand it with a long password', async () => {
    const { outcome, attempts } = await activate(longPassword, invalid)

    expect(outcome).toBe('activated')
    expect(attempts).toHaveLength(2)
    expect(attempts[1].algorithm).toBeNull()
    // The same encrypted secret, so nothing is less protected.
    expect(attempts[1].password).toEqual(attempts[0].password)
  })

  it('does not repeat other failures', async () => {
    expect(await activate(longPassword, rejected)).toMatchObject({
      outcome: rejected,
      attempts: { length: 1 },
    })
    expect(await activate('short', invalid)).toMatchObject({
      outcome: invalid,
      attempts: { length: 1 },
    })
    expect(await activate(longPassword, invalid, invalid)).toMatchObject({
      outcome: invalid,
      attempts: { length: 2 },
    })
  })
})

describe('IssuerConfiguration.newFrom (OPC 10000-6 §6.5.2.2, Table 55)', () => {
  const values = {
    resourceId: 'urn:test:server',
    authorityUrl: 'https://login.example.com',
    authorityProfileUri: 'http://opcfoundation.org/UA/Authorization#OAuth2',
    tokenEndpoint: '/token',
    authorizationEndpoint: '/authorize',
    requestTypes: ['authorization_code'],
    scopes: ['read'],
  }

  it.each(['ua:', 'ua.'])('reads the fields with the prefix %s', (prefix) => {
    const json = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [prefix + name, value]),
    )

    expect(IssuerConfiguration.newFrom(json)).toMatchObject(values)
  })
})

describe('protectUserToken (OPC 10000-4 Table 189)', () => {
  const nonce = createSessionNonce()

  async function protect(
    endpoint: EndpointDescription,
    tokenPolicyUri: string | null,
    password = 'secret',
    options?: TokenProtectionOptions,
  ): Promise<{ encryptionAlgorithm: string | null; isClearText: boolean }> {
    const token = new UserNameIdentityToken()
    token.userName = 'user'
    token.password = new TextEncoder().encode(password)
    const tokenPolicy = new UserTokenPolicy()
    tokenPolicy.securityPolicyUri = tokenPolicyUri
    await protectUserToken(token, tokenPolicy, endpoint, nonce, options)
    return {
      encryptionAlgorithm: token.encryptionAlgorithm ?? null,
      isClearText: new TextDecoder().decode(token.password!) === password,
    }
  }
  const clearText = { encryptionAlgorithm: null, isClearText: true }
  const encrypted = {
    encryptionAlgorithm: 'http://www.w3.org/2001/04/xmlenc#rsa-oaep',
    isClearText: false,
  }

  it('encrypts with the policy of the token, or else of the channel', async () => {
    const unsecured = makeEndpoint(None, SECURITY_POLICY_NONE_URI)

    expect(await protect(unsecured, SECURITY_POLICY_BASIC256SHA256_URI)).toEqual(encrypted)
    expect(await protect(makeEndpoint(Sign), null)).toEqual(encrypted)
    expect(await protect(makeEndpoint(SignAndEncrypt), '')).toEqual(encrypted)
  })

  it('sends clear text only as far as the policies allow', async () => {
    expect(await protect(makeEndpoint(SignAndEncrypt), SECURITY_POLICY_NONE_URI)).toEqual(clearText)
    await expect(protect(makeEndpoint(Sign), SECURITY_POLICY_NONE_URI)).rejects.toThrow('only signs')
    await expect(
      protect(makeEndpoint(Sign), SECURITY_POLICY_NONE_URI, 'secret', { allowUnencryptedUserTokens: true }),
    ).rejects.toThrow('only signs')
    await expect(protect(makeEndpoint(Sign), BASIC256)).rejects.toThrow('unsupported SecurityPolicy')
  })

  it('sends clear text without channel security only if this is allowed', async () => {
    const unsecured = makeEndpoint(None, SECURITY_POLICY_NONE_URI)

    for (const tokenPolicyUri of [null, SECURITY_POLICY_NONE_URI]) {
      await expect(protect(unsecured, tokenPolicyUri)).rejects.toThrow('allowUnencryptedUserTokens')
      const options = { allowUnencryptedUserTokens: true }
      expect(await protect(unsecured, tokenPolicyUri, 'secret', options)).toEqual(clearText)
    }
  })

  /** An RsaEncryptedSecret starts with the NodeId of its DataType, i=17545, and EncodingMask 1. */
  const isRsaEncryptedSecret = (data: Uint8Array | null | undefined): boolean =>
    [0x01, 0x00, 0x89, 0x44, 0x01].every((byte, index) => data?.[index] === byte)

  async function protectIssuedToken(
    endpoint: EndpointDescription,
    tokenPolicyUri: string | null,
    serverNonce: Uint8Array | null = nonce,
    options?: TokenProtectionOptions,
  ): Promise<IssuedIdentityToken> {
    const token = new IssuedIdentityToken()
    token.tokenData = new TextEncoder().encode('jwt')
    const tokenPolicy = new UserTokenPolicy()
    tokenPolicy.securityPolicyUri = tokenPolicyUri
    await protectUserToken(token, tokenPolicy, endpoint, serverNonce, options)
    return token
  }

  it('encrypts issued tokens of any length in the EncryptedSecret format', async () => {
    const unsecured = makeEndpoint(None, SECURITY_POLICY_NONE_URI)
    const tokens = await Promise.all([
      protectIssuedToken(unsecured, SECURITY_POLICY_BASIC256SHA256_URI),
      protectIssuedToken(makeEndpoint(Sign), null),
      protectIssuedToken(makeEndpoint(SignAndEncrypt), null),
    ])

    for (const token of tokens) {
      expect(isRsaEncryptedSecret(token.tokenData)).toBe(true)
      // §7.40.6: the client shall leave this field empty.
      expect(token.encryptionAlgorithm).toBeNull()
    }
  })

  it('sends issued tokens in clear text only as far as the policies allow', async () => {
    const unsecured = makeEndpoint(None, SECURITY_POLICY_NONE_URI)
    await expect(protectIssuedToken(unsecured, null)).rejects.toThrow('allowUnencryptedUserTokens')
    const options = { allowUnencryptedUserTokens: true }
    const token = await protectIssuedToken(unsecured, null, nonce, options)

    expect(new TextDecoder().decode(token.tokenData!)).toBe('jwt')
    await expect(
      protectIssuedToken(makeEndpoint(Sign), SECURITY_POLICY_NONE_URI),
    ).rejects.toThrow('only signs')
  })

  it('does not send a secret if the server gave nothing to encrypt it with', async () => {
    const withoutCertificate = makeEndpoint(SignAndEncrypt)
    withoutCertificate.serverCertificate = null

    await expect(protectIssuedToken(withoutCertificate, null)).rejects.toThrow('no certificate')
    await expect(protectIssuedToken(makeEndpoint(Sign), null, null)).rejects.toThrow('nonce')
  })

  it.each([
    ['64 bytes', 'x'.repeat(64), false],
    ['65 bytes', 'x'.repeat(65), true],
    ['33 characters of 2 bytes', 'ä'.repeat(33), true],
  ])('encrypts a password of %s in the format for its length', async (_name, password, isLong) => {
    for (const mode of [Sign, SignAndEncrypt]) {
      const token = new UserNameIdentityToken()
      token.password = new TextEncoder().encode(password)

      await protectUserToken(token, new UserTokenPolicy(), makeEndpoint(mode), nonce)

      expect(isRsaEncryptedSecret(token.password)).toBe(isLong)
      expect(token.encryptionAlgorithm).toBe(encrypted.encryptionAlgorithm)
    }
  })
})
