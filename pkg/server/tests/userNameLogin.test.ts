/**
 * Logins with user name and password (OPC 10000-4 §5.7.3, §7.40.2, §7.40.4 and §7.41,
 * OPC 10000-6 §6.8.2).
 */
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
  encryptEccSecret,
  encryptRsaSecret,
  encryptTokenSecret,
  ExtensionObject,
  findSecurityPolicy,
  initLoggerProvider,
  loadApplicationIdentity,
  LoggerFactory,
  type LogRecord,
  MessageSecurityModeEnum,
  NodeId,
  readEphemeralKey,
  RequestHeader,
  SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
  SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  SECURITY_POLICY_NONE_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
  StatusCode,
  UserNameIdentityToken,
  UserTokenTypeEnum,
} from 'opcjs-base'
import type { ApplicationIdentity, CertificateKeyType, ICertificateStore } from 'opcjs-base'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import type { ServerOptions } from '../src/configuration/configurationServer.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import type { UserCredentials } from '../src/security/userNameAuthentication.js'
import { makeEndpointDescriptions } from '../src/services/endpointDescriptions.js'
import { SessionService } from '../src/services/sessionService.js'
import { SessionManager } from '../src/sessions/sessionManager.js'

const ENDPOINT_URL = 'opc.wss://localhost:4840/opcua'
const CLIENT_URI = 'urn:test:client'
const USER = 'älice'
const PASSWORD = 'pässword'
const KEY_TYPES: CertificateKeyType[] = ['rsa', 'nistP256', 'nistP384', 'curve25519']
const { None, Sign, SignAndEncrypt } = MessageSecurityModeEnum
const {
  Good,
  BadIdentityChangeNotSupported,
  BadIdentityTokenInvalid,
  BadIdentityTokenRejected,
  BadUnexpectedError,
  BadUserAccessDenied,
} = StatusCode

const RSA_POLICIES = [
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
  SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
]
const EPHEMERAL_KEY_POLICIES = [
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
]

const directories: string[] = []
let serverStore: ICertificateStore
let emptyStore: ICertificateStore
let clientStore: ICertificateStore
let otherClient: ApplicationIdentity

async function createStore(applicationUri: string, keyTypes: CertificateKeyType[]) {
  const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-server-test-'))
  directories.push(pkiBaseDir)
  const store = await createDefaultCertificateStore({ pkiBaseDir })
  for (const keyType of keyTypes) {
    await store.generateOwn({ applicationUri, commonName: 'test' }, keyType)
  }
  return store
}

beforeAll(async () => {
  serverStore = await createStore('urn:test:server', KEY_TYPES)
  clientStore = await createStore(CLIENT_URI, KEY_TYPES)
  emptyStore = await createStore('urn:test:server', [])
  otherClient = (await loadApplicationIdentity(await createStore(CLIENT_URI, ['rsa']), 'rsa'))!
}, 60_000)

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

const authenticateUser = vi.fn<(credentials: UserCredentials) => boolean | Promise<boolean>>()
let config: ConfigurationServer
let service: SessionService
let manager: SessionManager
let nextChannelId = 1

function startService(options: Partial<ServerOptions> = {}): void {
  config = ConfigurationServer.fromOptions({
    productName: 'TestServer',
    certificateStore: serverStore,
    authenticateUser,
    ...options,
  })
  manager?.closeAllSessions()
  manager = new SessionManager(config)
  service = new SessionService(manager, config, [ENDPOINT_URL])
}

beforeEach(() => {
  authenticateUser.mockReset()
  authenticateUser.mockImplementation(
    ({ userName, password }) => userName === USER && password === PASSWORD,
  )
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  startService()
})

afterEach(() => {
  manager.closeAllSessions()
  vi.useRealTimers()
})

const realSetTimeout = setTimeout

/** Waits for the result with ten times the speed, since failed logins are answered with a delay. */
async function accelerate<T>(result: Promise<T>): Promise<T> {
  let isSettled = false
  const settle = () => { isSettled = true }
  result.then(settle, settle)
  while (!isSettled) {
    await new Promise((resolve) => realSetTimeout(resolve, 2))
    await vi.advanceTimersByTimeAsync(20)
  }
  return result
}

type TokenOptions = {
  userName?: string | null
  password?: string | Uint8Array
  policyId?: string
  algorithm?: string | null
  /** Changes the encrypted password. */
  tamper?: (password: Uint8Array) => Uint8Array
  /** Nonce to encrypt with instead of the last one. */
  serverNonce?: Uint8Array
  format?: 'clearText' | 'legacy' | 'encryptedSecret'
}

/** A client with a session on its own channel. */
class TestClient {
  serverNonce: Uint8Array = new Uint8Array(0)
  ephemeralKey?: Uint8Array
  authToken = new NodeId()
  private clientNonce = createSessionNonce()

  static async open(
    policyUri = SECURITY_POLICY_NONE_URI,
    mode = policyUri === SECURITY_POLICY_NONE_URI ? None : SignAndEncrypt,
    options: { identity?: ApplicationIdentity; address?: string } = {},
  ): Promise<TestClient> {
    const policy = findSecurityPolicy(policyUri)!
    const channel = await TestClient.openChannel(policyUri, mode, options.identity)
    const client = new TestClient(policy, mode, channel, options.address)
    const request = new CreateSessionRequest()
    request.requestHeader = client.makeHeader(true)
    request.clientDescription = new ApplicationDescription()
    request.clientDescription.applicationUri = CLIENT_URI
    request.clientCertificate = channel.local?.certificate ?? null
    request.clientNonce = client.clientNonce
    request.requestedSessionTimeout = 3_600_000
    const response = await service.createSession(request, channel.id, channel.serverSide)
    client.authToken = response.authenticationToken
    client.serverNonce = response.serverNonce!
    await client.readKey(response.responseHeader.additionalHeader)
    return client
  }

  private static async openChannel(
    policyUri: string,
    mode: MessageSecurityModeEnum,
    identity?: ApplicationIdentity,
  ) {
    const id = nextChannelId++
    if (mode === None) {
      return { id, clientSide: ChannelSecurity.none, serverSide: ChannelSecurity.none }
    }
    const policy = findSecurityPolicy(policyUri)!
    const local = identity ?? (await loadApplicationIdentity(clientStore, policy.certificateKeyType!))!
    const server = (await loadApplicationIdentity(serverStore, policy.certificateKeyType!))!
    const clientSide = new ChannelSecurity(policy, mode, {
      local,
      remoteCertificate: server.certificate,
    })
    const serverSide = new ChannelSecurity(policy, mode, {
      local: server,
      remoteCertificate: local.certificate,
    })
    if (policy.enhancements) {
      const position = { tokenId: 0, lastSequenceNumber: 0 }
      const headers = () => new Uint8Array(16)
      const [clientMessages, serverMessages] = [
        await clientSide.getAsymmetricSecurity(),
        await serverSide.getAsymmetricSecurity(),
      ]
      await serverMessages.open(
        await clientMessages.secure(headers(), createSessionNonce(), position), 16, position,
      )
      await clientMessages.open(
        await serverMessages.secure(headers(), createSessionNonce(), position), 16, position,
      )
    }
    return { id, clientSide, serverSide, local, server }
  }

  async moveToNewChannel(): Promise<void> {
    this.channel = await TestClient.openChannel(this.policy.uri, this.mode)
  }

  async login(options: TokenOptions = {}): Promise<number> {
    return this.activate(ExtensionObject.newBinary(await this.makeToken(options)))
  }

  async loginAnonymously(isKeyRequested = false): Promise<number> {
    const token = new AnonymousIdentityToken()
    token.policyId = 'anonymous'
    return this.activate(ExtensionObject.newBinary(token), isKeyRequested)
  }

  async activate(token: ExtensionObject, isKeyRequested = false): Promise<number> {
    const request = new ActivateSessionRequest()
    request.requestHeader = this.makeHeader(isKeyRequested)
    if (this.mode !== None) {
      const nonces = { clientNonce: this.clientNonce, serverNonce: this.serverNonce }
      request.clientSignature = await createClientSignature(this.channel.clientSide, nonces)
    }
    request.userIdentityToken = token
    const response = await accelerate(
      service.activateSession(request, this.channel.id, this.channel.serverSide, this.address),
    )
    if ('serverNonce' in response) {
      this.serverNonce = response.serverNonce!
      await this.readKey(response.responseHeader.additionalHeader)
    }
    return response.responseHeader.serviceResult
  }

  async makeToken(options: TokenOptions): Promise<UserNameIdentityToken> {
    const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])
    const endpoint = endpoints.find(({ securityPolicyUri, securityMode }) =>
      securityPolicyUri === this.policy.uri && securityMode === this.mode)
    const tokenPolicy = endpoint?.userIdentityTokens.find(
      ({ tokenType }) => tokenType === UserTokenTypeEnum.UserName,
    )
    const policy = findSecurityPolicy(tokenPolicy?.securityPolicyUri ?? this.policy.uri)!
    const { password = PASSWORD, serverNonce = this.serverNonce, tamper = (data) => data } = options
    const secret = typeof password === 'string' ? new TextEncoder().encode(password) : password
    const format =
      options.format ?? (policy.uri === SECURITY_POLICY_NONE_URI ? 'clearText' : 'legacy')

    let encrypted: Uint8Array = secret
    if (format !== 'clearText') {
      const certificate = endpoint!.serverCertificate!
      if (policy.enhancements) {
        const { local } = this.channel
        encrypted = await encryptEccSecret(policy, local!, this.ephemeralKey!, secret, serverNonce)
      } else {
        const encrypt = format === 'legacy' ? encryptTokenSecret : encryptRsaSecret
        encrypted = await encrypt(policy, certificate, secret, serverNonce)
      }
    }
    const token = new UserNameIdentityToken()
    token.policyId = options.policyId ?? tokenPolicy?.policyId ?? 'none offered'
    token.userName = options.userName === undefined ? USER : options.userName
    token.password = tamper(encrypted)
    const algorithm = format === 'clearText' ? null : (policy.asymmetricEncryptionUri ?? null)
    token.encryptionAlgorithm = options.algorithm === undefined ? algorithm : options.algorithm
    return token
  }

  private async readKey(header: ExtensionObject | null | undefined): Promise<void> {
    if (!this.policy.enhancements) return
    const { server } = this.channel
    this.ephemeralKey =
      (await readEphemeralKey(header, this.policy, server!.certificate)) ?? this.ephemeralKey
  }

  private makeHeader(isKeyRequested: boolean): RequestHeader {
    const header = new RequestHeader()
    header.authenticationToken = this.authToken
    header.requestHandle = 1
    header.additionalHeader =
      isKeyRequested && this.policy.enhancements
        ? createEphemeralKeyRequest(this.policy)
        : ExtensionObject.newEmpty()
    return header
  }

  private constructor(
    private readonly policy: NonNullable<ReturnType<typeof findSecurityPolicy>>,
    private readonly mode: MessageSecurityModeEnum,
    private channel: Awaited<ReturnType<typeof TestClient.openChannel>>,
    private readonly address = '192.0.2.1',
  ) {}
}

async function getUserNamePolicies() {
  const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])
  return endpoints.map(({ securityMode, securityPolicyUri, userIdentityTokens }) => ({
    securityMode,
    securityPolicyUri,
    tokens: userIdentityTokens.filter(({ tokenType }) => tokenType === UserTokenTypeEnum.UserName),
  }))
}

const flipLastBit = (data: Uint8Array): Uint8Array => {
  const changed = Uint8Array.from(data)
  changed[changed.length - 1] ^= 1
  return changed
}

describe('endpoints', () => {
  it('offer one user name policy each, which always encrypts the password (§7.41)', async () => {
    const endpoints = await getUserNamePolicies()

    expect(endpoints).toHaveLength(1 + 2 * 7)
    for (const { securityMode, securityPolicyUri, tokens } of endpoints) {
      expect(tokens).toHaveLength(1)
      expect(tokens[0].securityPolicyUri).toBe(
        securityMode === None ? SECURITY_POLICY_BASIC256SHA256_URI : securityPolicyUri,
      )
    }
  })

  it('have the certificate for the password even without security (§7.41)', async () => {
    const [unsecured] = await makeEndpointDescriptions(config, [ENDPOINT_URL])
    const { certificate } = (await loadApplicationIdentity(serverStore, 'rsa'))!

    expect(unsecured.securityMode).toBe(None)
    expect(unsecured.serverCertificate).toEqual(certificate)
  })

  it('use the same policyId only for the same policy (§7.41)', async () => {
    const uris = new Map<string, Set<string>>()
    for (const { tokens: [{ policyId, securityPolicyUri }] } of await getUserNamePolicies()) {
      uris.set(policyId!, (uris.get(policyId!) ?? new Set()).add(securityPolicyUri!))
    }

    expect(uris.size).toBe(7)
    expect([...uris.values()].every((set) => set.size === 1)).toBe(true)
  })

  it('offer no user names if the application does not check them', async () => {
    startService({ authenticateUser: undefined })

    expect((await getUserNamePolicies()).flatMap(({ tokens }) => tokens)).toEqual([])
    const [unsecured] = await makeEndpointDescriptions(config, [ENDPOINT_URL])
    expect(unsecured.serverCertificate).toBeNull()
    expect(await (await TestClient.open()).login({ format: 'clearText' })).toBe(BadIdentityTokenInvalid)
  })
})

describe.each([...RSA_POLICIES, ...EPHEMERAL_KEY_POLICIES])('%s', (policyUri) => {
  it.each([Sign, SignAndEncrypt])('accepts and rejects users with mode %i', async (mode) => {
    const client = await TestClient.open(policyUri, mode)

    expect(await client.login({ password: 'wrong' })).toBe(BadUserAccessDenied)
    expect(await client.login({ userName: 'bob' })).toBe(BadUserAccessDenied)
    expect(await client.login()).toBe(Good)
    expect(authenticateUser).toHaveBeenLastCalledWith({ userName: USER, password: PASSWORD })
    expect(await client.login()).toBe(Good)
    expect(manager.validateSession(client.authToken).userName).toBe(USER)
  })

  it('rejects clear text, manipulated data and an old nonce, without asking the application', async () => {
    const client = await TestClient.open(policyUri)
    const { serverNonce } = client
    expect(await client.loginAnonymously()).toBe(Good)

    for (const options of [
      { format: 'clearText' },
      { tamper: flipLastBit },
      { tamper: (data) => data.subarray(0, 20) },
      { serverNonce },
    ] satisfies TokenOptions[]) {
      expect(await client.login(options)).toBe(BadIdentityTokenInvalid)
    }
    expect(authenticateUser).not.toHaveBeenCalled()
    expect(await client.login()).toBe(Good)
  })
})

describe.each(RSA_POLICIES)('RSA encrypted passwords: %s', (policyUri) => {
  it.each(['', 'x'.repeat(65), 'ä'.repeat(500)])('accepts the EncryptedSecret format', async (password) => {
    authenticateUser.mockResolvedValue(true)
    const client = await TestClient.open(policyUri)

    // UA-.NETStandard sends no algorithm in this case.
    for (const algorithm of [undefined, null, '']) {
      expect(await client.login({ password, format: 'encryptedSecret', algorithm })).toBe(Good)
      expect(authenticateUser).toHaveBeenLastCalledWith({ userName: USER, password })
    }
  })

  it('rejects another algorithm (Table 188)', async () => {
    const client = await TestClient.open(policyUri)

    expect(await client.login({ algorithm: 'http://example.com/other' })).toBe(BadIdentityTokenInvalid)
    expect(await client.login({ algorithm: null })).toBe(BadIdentityTokenInvalid)
  })
})

describe.each(EPHEMERAL_KEY_POLICIES)('ephemeral keys: %s (OPC 10000-6 §6.8.2)', (policyUri) => {
  it('accepts each key once, and replaces it without request', async () => {
    const client = await TestClient.open(policyUri)
    const usedKey = client.ephemeralKey

    expect(await client.login()).toBe(Good)
    expect(client.ephemeralKey).not.toEqual(usedKey)
    const newKey = client.ephemeralKey
    client.ephemeralKey = usedKey
    expect(await client.login()).toBe(BadIdentityTokenInvalid)
    client.ephemeralKey = newKey
    expect(await client.login()).toBe(Good)
  })

  it('keeps an unused key, unless another one is requested', async () => {
    const client = await TestClient.open(policyUri)
    const firstKey = client.ephemeralKey

    expect(await client.loginAnonymously()).toBe(Good)
    expect(client.ephemeralKey).toEqual(firstKey)
    expect(await client.loginAnonymously(true)).toBe(Good)
    expect(client.ephemeralKey).not.toEqual(firstKey)
    expect(await client.login()).toBe(Good)
  })

  it('ignores the algorithm (OPC 10000-4 Table 188)', async () => {
    const client = await TestClient.open(policyUri)

    expect(await client.login({ algorithm: 'http://example.com/other' })).toBe(Good)
  })
})

describe('a channel without security', () => {
  it('accepts encrypted passwords only', async () => {
    startService({ allowUnencryptedPasswords: true })
    const client = await TestClient.open()

    expect(await client.login({ format: 'clearText' })).toBe(BadIdentityTokenInvalid)
    expect(await client.login({ format: 'clearText', policyId: 'username_None' })).toBe(BadIdentityTokenInvalid)
    expect(authenticateUser).not.toHaveBeenCalled()
    expect(await client.login()).toBe(Good)
    expect(await client.login({ format: 'encryptedSecret' })).toBe(Good)
  })

  it('offers and accepts no user names without a certificate', async () => {
    startService({ certificateStore: emptyStore })

    expect((await getUserNamePolicies()).flatMap(({ tokens }) => tokens)).toEqual([])
    const client = await TestClient.open()
    for (const policyId of ['username_None', 'username_Basic256Sha256']) {
      expect(await client.login({ policyId, format: 'clearText' })).toBe(BadIdentityTokenInvalid)
    }
    expect(authenticateUser).not.toHaveBeenCalled()
  })

  it('accepts clear text without a certificate if this is allowed', async () => {
    startService({ certificateStore: emptyStore, allowUnencryptedPasswords: true })
    const client = await TestClient.open()

    expect((await getUserNamePolicies())[0].tokens[0].securityPolicyUri).toBe(SECURITY_POLICY_NONE_URI)
    expect(await client.login({ algorithm: 'http://example.com/other' })).toBe(BadIdentityTokenInvalid)
    expect(await client.login({ password: 'wrong' })).toBe(BadUserAccessDenied)
    expect(await client.login()).toBe(Good)
  })
})

describe('tokens', () => {
  it.each<[string, TokenOptions]>([
    ['without user name', { userName: null }],
    ['with an empty user name', { userName: '' }],
    ['with the policy of another endpoint', { policyId: 'username_Aes128_Sha256_RsaOaep' }],
    ['with the anonymous policy', { policyId: 'anonymous' }],
    ['with a password that is not UTF-8', { password: new Uint8Array([0xff, 0xfe]) }],
  ])('%s are invalid', async (_name, options) => {
    const client = await TestClient.open(SECURITY_POLICY_BASIC256SHA256_URI)

    expect(await client.login(options)).toBe(BadIdentityTokenInvalid)
    expect(authenticateUser).not.toHaveBeenCalled()
  })

  it('are only accepted if the function returns true', async () => {
    const client = await TestClient.open()

    for (const result of [undefined, 'false', 1, {}]) {
      authenticateUser.mockResolvedValueOnce(result as never)
      expect(await client.login()).toBe(BadUserAccessDenied)
    }
  })

  it('are never logged, not even if the function fails', async () => {
    const records: LogRecord[] = []
    const sink = { log: (record: LogRecord) => records.push(record) }
    initLoggerProvider(new LoggerFactory({ defaultLevel: 'TRACE', sink }))
    startService({ maxFailedLogins: 2 })
    const client = await TestClient.open()
    authenticateUser.mockRejectedValueOnce(new Error('database is down'))

    expect(await client.login()).toBe(BadUnexpectedError)
    const output = () => records.map(({ message, args }: LogRecord & { args?: unknown[] }) =>
      [message, ...(args ?? [])].map(String).join(' ')).join('\n')
    expect(output()).toContain('database is down')
    await client.login()
    await client.login({ password: 'wrong' })
    await client.login({ password: 'wrong' })

    expect(output()).toContain('locked out')
    expect(output() + JSON.stringify(records)).not.toMatch(/älice|pässword/)
  })
})

describe('anonymous users', () => {
  it('can be refused', async () => {
    startService({ allowAnonymous: false })
    const client = await TestClient.open()

    const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])
    const types = endpoints.flatMap(({ userIdentityTokens }) => userIdentityTokens.map((t) => t.tokenType))
    expect(new Set(types)).toEqual(new Set([UserTokenTypeEnum.UserName]))
    expect(await client.loginAnonymously()).toBe(BadIdentityTokenRejected)
    expect(await client.activate(ExtensionObject.newEmpty())).toBe(BadIdentityTokenRejected)
    expect(await client.login()).toBe(Good)
  })

  it('leave no endpoint on which nobody could log in', async () => {
    startService({ allowAnonymous: false, certificateStore: emptyStore })
    expect(await makeEndpointDescriptions(config, [ENDPOINT_URL])).toEqual([])
  })

  it('cannot be refused without another way to log in', async () => {
    const server = new OpcUaServer({ productName: 'TestServer', port: 0, allowAnonymous: false })
    await expect(server.start()).rejects.toThrow('authenticateUser')
  })
})

describe('sessions', () => {
  it('change the user on the same channel, and keep the last one after a failure', async () => {
    const client = await TestClient.open(SECURITY_POLICY_BASIC256SHA256_URI)
    const getUser = () => manager.validateSession(client.authToken).userName

    expect(await client.loginAnonymously()).toBe(Good)
    expect(getUser()).toBeUndefined()
    expect(await client.login()).toBe(Good)
    expect(await client.login({ password: 'wrong' })).toBe(BadUserAccessDenied)
    expect(getUser()).toBe(USER)
    expect(await client.loginAnonymously()).toBe(Good)
    expect(getUser()).toBeUndefined()
  })

  it.each([
    [SECURITY_POLICY_NONE_URI, None],
    [SECURITY_POLICY_BASIC256SHA256_URI, Sign],
    [SECURITY_POLICY_ECC_NISTP256_AESGCM_URI, SignAndEncrypt],
  ])('move to another channel with the same user only (§5.7.3.1): %s, mode %i', async (uri, mode) => {
    authenticateUser.mockReturnValue(true)
    const client = await TestClient.open(uri, mode)
    expect(await client.login()).toBe(Good)
    await client.moveToNewChannel()

    expect(await client.login({ userName: 'bob' })).toBe(BadIdentityChangeNotSupported)
    expect(await client.loginAnonymously()).toBe(BadIdentityChangeNotSupported)
    expect(await client.login()).toBe(Good)
    expect(await client.login({ userName: 'bob' })).toBe(Good)
  })

  it('use a server nonce only once, even for parallel logins', async () => {
    const client = await TestClient.open()
    const token = ExtensionObject.newBinary(await client.makeToken({}))

    const results = await Promise.all([client.activate(token), client.activate(token)])

    expect(results.filter((result) => result === Good)).toHaveLength(1)
    expect(results.filter((result) => result !== Good)).toHaveLength(1)
  })

  it('use a server nonce only once, even for parallel activations of anonymous users', async () => {
    const client = await TestClient.open()

    const results = await Promise.all([client.loginAnonymously(), client.loginAnonymously()])

    expect(results.sort()).toEqual([Good, StatusCode.BadNonceInvalid])
  })

  it('are not activated if they were closed during the login', async () => {
    const client = await TestClient.open()
    authenticateUser.mockImplementation(() => {
      manager.closeSession(client.authToken)
      return true
    })

    expect(await client.login()).toBe(StatusCode.BadSessionIdInvalid)
  })
})

describe('failed logins', () => {
  const failLogins = async (client: TestClient, count: number) => {
    for (let i = 0; i < count; i++) await client.login({ password: 'wrong' })
  }

  it('lock out the client for a while after five attempts (§7.40.2.1)', async () => {
    const client = await TestClient.open()
    await failLogins(client, 5)
    expect(authenticateUser).toHaveBeenCalledTimes(5)

    expect(await client.login()).toBe(BadUserAccessDenied)
    expect(await (await TestClient.open()).login()).toBe(BadUserAccessDenied)
    expect(authenticateUser).toHaveBeenCalledTimes(5)
    expect(await client.loginAnonymously()).toBe(Good)

    vi.setSystemTime(Date.now() + 60_000)
    expect(await client.login()).toBe(Good)
  })

  it('are not forgotten after a successful login', async () => {
    const client = await TestClient.open()
    await failLogins(client, 4)
    expect(await client.login()).toBe(Good)
    await failLogins(client, 1)

    expect(await client.login()).toBe(BadUserAccessDenied)
  })

  it('count if the password cannot be decrypted', async () => {
    startService({ maxFailedLogins: 2 })
    const client = await TestClient.open()
    await client.login({ tamper: flipLastBit })
    await client.login({ tamper: flipLastBit })

    expect(await client.login()).toBe(BadUserAccessDenied)
  })

  it('do not count if the application could not check them', async () => {
    startService({ maxFailedLogins: 1 })
    const client = await TestClient.open()
    authenticateUser.mockRejectedValueOnce(new Error('database is down'))

    expect(await client.login()).toBe(BadUnexpectedError)
    expect(await client.login()).toBe(Good)
  })

  it('do not affect clients with another address or certificate', async () => {
    startService({ maxFailedLogins: 1 })
    const uri = SECURITY_POLICY_BASIC256SHA256_URI
    await failLogins(await TestClient.open(), 1)

    expect(await (await TestClient.open()).login()).toBe(BadUserAccessDenied)
    const neighbour = await TestClient.open(undefined, undefined, { address: '192.0.2.2' })
    expect(await neighbour.login()).toBe(Good)
    const secured = await TestClient.open(uri)
    expect(await secured.login()).toBe(Good)
    await failLogins(secured, 1)
    expect(await secured.login()).toBe(BadUserAccessDenied)
    const other = await TestClient.open(uri, SignAndEncrypt, { identity: otherClient })
    expect(await other.login()).toBe(Good)
  })

  it('cannot be started in parallel to exceed the limit', async () => {
    startService({ maxFailedLogins: 3 })
    const clients = await Promise.all(Array.from({ length: 10 }, () => TestClient.open()))

    const results = await Promise.all(clients.map((client) => client.login({ password: 'wrong' })))

    expect(new Set(results)).toEqual(new Set([BadUserAccessDenied]))
    expect(authenticateUser).toHaveBeenCalledTimes(3)
  })

  it('are answered after the same time, whatever the reason is', async () => {
    startService({ maxFailedLogins: 3 })
    const client = await TestClient.open()
    const measure = async (options: TokenOptions) => {
      const start = Date.now()
      const result = await client.login(options)
      return { result, duration: Date.now() - start }
    }

    const slowly = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200))
    authenticateUser.mockImplementationOnce(slowly)
    const failures = [
      await measure({ password: 'wrong' }),
      await measure({ password: 'wrong' }),
      await measure({ tamper: flipLastBit }),
      await measure({}),
    ]

    expect(failures.map(({ result }) => result)).toEqual([
      BadUserAccessDenied, BadUserAccessDenied, BadIdentityTokenInvalid, BadUserAccessDenied,
    ])
    for (const { duration } of failures) {
      expect(duration).toBeGreaterThanOrEqual(500)
      expect(duration).toBeLessThan(800)
    }
  })
})
