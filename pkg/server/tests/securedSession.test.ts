/** Sessions and channels with SecurityPolicy Basic256Sha256 (OPC 10000-4 §5.7.2, §5.7.3, §6.1.3). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  ActivateSessionRequest,
  AnonymousIdentityToken,
  ApplicationDescription,
  ChannelSecurity,
  createDefaultCertificateStore,
  CreateSessionRequest,
  createSessionNonce,
  ExtensionObject,
  findSecurityPolicy,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  NodeId,
  RequestHeader,
  SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
  SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_NONE_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
  signSessionData,
  StatusCode,
  verifySessionSignature,
} from 'opcjs-base'
import type { ApplicationIdentity, ICertificateStore } from 'opcjs-base'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { createSecurityNegotiator } from '../src/secureChannel/securityNegotiator.js'
import { makeEndpointDescriptions } from '../src/services/endpointDescriptions.js'
import { SessionService } from '../src/services/sessionService.js'
import { SessionManager } from '../src/sessions/sessionManager.js'

const ENDPOINT_URL = 'opc.wss://localhost:4840/opcua'
const CLIENT_URI = 'urn:test:client'
const CHANNEL_ID = 1

const policy = findSecurityPolicy(SECURITY_POLICY_BASIC256SHA256_URI)!
const directories: string[] = []
let serverStore: ICertificateStore
let client: ApplicationIdentity
let server: ApplicationIdentity
let stranger: ApplicationIdentity
let config: ConfigurationServer
let manager: SessionManager
let service: SessionService

async function createStore(applicationUri: string): Promise<ICertificateStore> {
  const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-server-test-'))
  directories.push(pkiBaseDir)
  const store = await createDefaultCertificateStore({ pkiBaseDir })
  await store.generateOwn({ applicationUri, commonName: 'test' })
  return store
}

async function createIdentity(applicationUri: string): Promise<ApplicationIdentity> {
  return (await loadApplicationIdentity(await createStore(applicationUri)))!
}

/** Security of a channel, seen from the end that owns `local`. */
function secure(
  local: ApplicationIdentity,
  remote: ApplicationIdentity,
  mode = MessageSecurityModeEnum.SignAndEncrypt,
): ChannelSecurity {
  return new ChannelSecurity(policy, mode, { local, remoteCertificate: remote.certificate })
}

function makeHeader(authenticationToken = new NodeId()): RequestHeader {
  const header = new RequestHeader()
  header.authenticationToken = authenticationToken
  header.requestHandle = 1
  return header
}

function makeCreateRequest(): CreateSessionRequest {
  const request = new CreateSessionRequest()
  request.requestHeader = makeHeader()
  request.clientDescription = new ApplicationDescription()
  request.clientDescription.applicationUri = CLIENT_URI
  request.clientCertificate = client.certificate
  request.clientNonce = createSessionNonce()
  request.requestedSessionTimeout = 60_000
  return request
}

/** Activates the session as `identity` and returns the resulting status. */
async function activate(
  authenticationToken: NodeId,
  serverNonce: Uint8Array,
  options: { identity?: ApplicationIdentity; channelId?: number; mode?: MessageSecurityModeEnum } = {},
) {
  const { identity = client, channelId = CHANNEL_ID, mode } = options
  const request = new ActivateSessionRequest()
  request.requestHeader = makeHeader(authenticationToken)
  request.clientSignature = await signSessionData(secure(identity, server, mode), serverNonce)
  const token = new AnonymousIdentityToken()
  token.policyId = 'anonymous'
  request.userIdentityToken = ExtensionObject.newBinary(token)
  const response = await service.activateSession(request, channelId, secure(server, client, mode))
  return {
    status: response.responseHeader.serviceResult,
    serverNonce: 'serverNonce' in response ? response.serverNonce! : new Uint8Array(0),
  }
}

beforeAll(async () => {
  serverStore = await createStore('urn:test:server')
  server = (await loadApplicationIdentity(serverStore))!
  client = await createIdentity(CLIENT_URI)
  stranger = await createIdentity('urn:test:stranger')
  await serverStore.addTrusted(client.certificate)
}, 60_000)

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
})

beforeEach(() => {
  config = ConfigurationServer.fromOptions({
    productName: 'TestServer',
    certificateStore: serverStore,
  })
  manager = new SessionManager(config)
  service = new SessionService(manager, config, [ENDPOINT_URL])
  return () => manager.closeAllSessions()
})

describe('endpoints', () => {
  it('include all policies with RSA keys once the server has an RSA certificate', async () => {
    const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])

    const [unsecured, ...secured] = endpoints
    expect([unsecured.securityPolicyUri, unsecured.securityMode]).toEqual([
      SECURITY_POLICY_NONE_URI,
      MessageSecurityModeEnum.None,
    ])
    expect(secured.map((e) => [e.securityPolicyUri, e.securityMode])).toEqual(
      [
        SECURITY_POLICY_BASIC256SHA256_URI,
        SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
        SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
        SECURITY_POLICY_RSA_DH_AESGCM_URI,
      ].flatMap((uri) => [
        [uri, MessageSecurityModeEnum.Sign],
        [uri, MessageSecurityModeEnum.SignAndEncrypt],
      ]),
    )
    for (const endpoint of secured) {
      expect(endpoint.serverCertificate).toEqual(server.certificate)
    }
  })

  it('leave out a certificate that cannot be read', async () => {
    const getOwn: ICertificateStore['getOwn'] = (keyType) =>
      keyType === 'nistP256' ? Promise.reject(new Error('damaged')) : serverStore.getOwn(keyType)
    config.certificateStore = Object.assign(Object.create(serverStore) as ICertificateStore, {
      getOwn,
    })

    const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])

    config.certificateStore = serverStore
    expect(endpoints).toEqual(await makeEndpointDescriptions(config, [ENDPOINT_URL]))
  })

  it('rank encryption above any policy that only signs', async () => {
    const secured = (await makeEndpointDescriptions(config, [ENDPOINT_URL])).slice(1)
    const levels = (mode: MessageSecurityModeEnum) =>
      secured.filter((e) => e.securityMode === mode).map((e) => e.securityLevel)

    expect(Math.min(...levels(MessageSecurityModeEnum.SignAndEncrypt))).toBeGreaterThan(
      Math.max(...levels(MessageSecurityModeEnum.Sign)),
    )
  })

  it('omit SecurityPolicy None when it is not allowed', async () => {
    config.allowSecurityPolicyNone = false

    const endpoints = await makeEndpointDescriptions(config, [ENDPOINT_URL])

    expect(endpoints.map((e) => e.securityPolicyUri)).not.toContain(SECURITY_POLICY_NONE_URI)
    await expect(service.createSession(makeCreateRequest(), CHANNEL_ID)).rejects.toMatchObject({
      statusCode: StatusCode.BadSecurityPolicyRejected,
    })
  })
})

describe('SecurityNegotiator', () => {
  it('accepts a trusted client', async () => {
    const security = await createSecurityNegotiator(config)(
      await secure(client, server).createSecurityHeader(),
    )

    expect(security.policy.uri).toBe(SECURITY_POLICY_BASIC256SHA256_URI)
    expect(security.certificates?.remoteCertificate).toEqual(client.certificate)
  })

  it('rejects an untrusted client without telling why', async () => {
    const header = await secure(stranger, server).createSecurityHeader()

    await expect(createSecurityNegotiator(config)(header)).rejects.toMatchObject({
      statusCode: StatusCode.BadSecurityChecksFailed,
      message: 'The client certificate was rejected.',
    })
  })

  it('rejects an unsupported policy, and any policy without own certificate', async () => {
    const header = await secure(client, server).createSecurityHeader()
    const rejection = { statusCode: StatusCode.BadSecurityPolicyRejected }

    config.certificateStore = undefined
    await expect(createSecurityNegotiator(config)(header)).rejects.toMatchObject(rejection)

    config.certificateStore = serverStore
    header.securityPolicyUri = 'http://opcfoundation.org/UA/SecurityPolicy#Basic256'
    await expect(createSecurityNegotiator(config)(header)).rejects.toMatchObject(rejection)
  })
})

describe('CreateSession without security', () => {
  it('works although the certificate cannot be read', async () => {
    config.certificateStore = Object.assign(Object.create(serverStore) as ICertificateStore, {
      getOwn: () => Promise.reject(new Error('damaged')),
    })

    const response = await service.createSession(makeCreateRequest(), CHANNEL_ID)

    expect(response.responseHeader?.serviceResult).toBe(StatusCode.Good)
    expect(response.serverCertificate).toBeNull()
  })
})

describe('CreateSession on a secured channel', () => {
  const create = (request: CreateSessionRequest) =>
    service.createSession(request, CHANNEL_ID, secure(server, client))

  it('proves possession of the server certificate', async () => {
    const request = makeCreateRequest()

    const response = await create(request)

    expect(response.serverCertificate).toEqual(server.certificate)
    expect(
      await verifySessionSignature(
        secure(client, server),
        response.serverSignature,
        client.certificate,
        request.clientNonce!,
      ),
    ).toBe(true)
  })

  it('rejects another certificate, application URI or a short nonce', async () => {
    const otherCertificate = makeCreateRequest()
    otherCertificate.clientCertificate = stranger.certificate
    const otherUri = makeCreateRequest()
    otherUri.clientDescription.applicationUri = 'urn:test:other'
    const shortNonce = makeCreateRequest()
    shortNonce.clientNonce = new Uint8Array(31)

    await expect(create(otherCertificate)).rejects.toMatchObject({
      statusCode: StatusCode.BadSecurityChecksFailed,
    })
    await expect(create(otherUri)).rejects.toMatchObject({
      statusCode: StatusCode.BadCertificateUriInvalid,
    })
    await expect(create(shortNonce)).rejects.toMatchObject({
      statusCode: StatusCode.BadNonceInvalid,
    })
    expect(manager.sessionCount).toBe(0)
  })
})

describe('ActivateSession on a secured channel', () => {
  async function createSession(mode?: MessageSecurityModeEnum) {
    const response = await service.createSession(
      makeCreateRequest(),
      CHANNEL_ID,
      secure(server, client, mode),
    )
    return { token: response.authenticationToken, nonce: response.serverNonce! }
  }

  it('accepts the owner of the client certificate, with a new nonce every time', async () => {
    const { token, nonce } = await createSession()

    const first = await activate(token, nonce)
    expect(first.status).toBe(StatusCode.Good)
    expect(first.serverNonce).not.toEqual(nonce)

    expect((await activate(token, nonce)).status).toBe(StatusCode.BadApplicationSignatureInvalid)
    expect((await activate(token, first.serverNonce)).status).toBe(StatusCode.Good)
  })

  it('rejects a signature made with another key', async () => {
    const { token, nonce } = await createSession()

    const { status } = await activate(token, nonce, { identity: stranger })

    expect(status).toBe(StatusCode.BadApplicationSignatureInvalid)
    expect(() => manager.validateSession(token)).toThrow('not been activated')
  })

  it('moves an active session to another encrypted channel, which then owns it', async () => {
    const { token, nonce } = await createSession()
    expect((await activate(token, nonce, { channelId: 2 })).status).toBe(
      StatusCode.BadSecureChannelIdInvalid,
    )
    const { serverNonce } = await activate(token, nonce)

    expect((await activate(token, serverNonce, { channelId: 2 })).status).toBe(StatusCode.Good)

    expect(() => manager.validateSession(token, 2)).not.toThrow()
    expect(() => manager.validateSession(token, CHANNEL_ID)).toThrow('another secure channel')
  })

  it('does not move an anonymous session of a channel that only signs', async () => {
    const mode = MessageSecurityModeEnum.Sign
    const { token, nonce } = await createSession(mode)
    const { serverNonce } = await activate(token, nonce, { mode })

    const { status } = await activate(token, serverNonce, { mode, channelId: 2 })

    expect(status).toBe(StatusCode.BadIdentityTokenRejected)
  })
})
