/**
 * User identity tokens that the server cannot decode or does not support
 * (OPC 10000-4 §5.7.3 and §7.40, OPC 10000-6 §5.2.2.15), from the encoded request to the response.
 */
import {
  ActivateSessionRequest,
  ActivateSessionResponse,
  AnonymousIdentityToken,
  CreateSessionRequest,
  CreateSessionResponse,
  ExtensionObject,
  ExtensionObjectEncoding,
  GetEndpointsRequest,
  initLoggerProvider,
  type IOpcType,
  type LogRecord,
  LoggerFactory,
  NodeId,
  RequestHeader,
  ServiceFault,
  SignatureData,
  StatusCode,
  UserNameIdentityToken,
  X509IdentityToken,
} from 'opcjs-base'
import { beforeEach, describe, expect, it } from 'vitest'

import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { ServiceDispatcher } from '../src/services/serviceDispatcher.js'
import { SessionService } from '../src/services/sessionService.js'
import { SessionManager } from '../src/sessions/sessionManager.js'

const { None, Binary, Xml } = ExtensionObjectEncoding
const REQUEST_HANDLE = 42

let configuration: ConfigurationServer
let dispatcher: ServiceDispatcher
let authToken: NodeId

function createHeader(): RequestHeader {
  const header = new RequestHeader()
  header.authenticationToken = authToken ?? new NodeId()
  header.requestHandle = REQUEST_HANDLE
  header.timestamp = new Date()
  header.timeoutHint = 0
  header.returnDiagnostics = 0
  header.auditEntryId = null
  header.additionalHeader = ExtensionObject.newEmpty()
  return header
}

/** Sends the request in its encoded form, as only decoding it reveals the problems tested here. */
async function send(request: IOpcType): Promise<IOpcType> {
  const encoded = configuration.encoder.encode(request, 'binary')
  return dispatcher.dispatch(configuration.decoder.decode(encoded, 'binary'), 1)
}

async function activate(token: ExtensionObject): Promise<IOpcType> {
  const signature = new SignatureData()
  signature.algorithm = null
  signature.signature = null
  const request = new ActivateSessionRequest()
  request.requestHeader = createHeader()
  request.clientSignature = signature
  request.clientSoftwareCertificates = []
  request.localeIds = []
  request.userIdentityToken = token
  request.userTokenSignature = signature
  return send(request)
}

function createAnonymousToken(): ExtensionObject {
  const token = new AnonymousIdentityToken()
  token.policyId = 'anonymous'
  return ExtensionObject.newBinary(token)
}

beforeEach(async () => {
  configuration = ConfigurationServer.getSimple('TestServer', 'test')
  const sessionManager = new SessionManager(configuration)
  const sessionService = new SessionService(sessionManager, configuration, ['opc.wss://localhost/opcua'])
  const unused = undefined as never
  dispatcher = new ServiceDispatcher(sessionManager, sessionService, unused, unused, unused, unused, unused)

  const request = new CreateSessionRequest()
  request.requestedSessionTimeout = 60_000
  request.requestHeader = createHeader()
  authToken = ((await dispatcher.dispatch(request, 1)) as CreateSessionResponse).authenticationToken
})

const anonymousId = new AnonymousIdentityToken().getBinaryEncodingId()
const userNameId = new UserNameIdentityToken().getBinaryEncodingId()
const garbage = new Uint8Array([200, 0, 0, 0, 1])

describe('ActivateSession', () => {
  it.each<[string, ExtensionObject]>([
    ['of an unknown type', new ExtensionObject(new NodeId(0, 999_999), Binary, undefined, garbage)],
    ['of an unknown type without a body', new ExtensionObject(new NodeId(0, 999_999), None)],
    ['with a string as type', new ExtensionObject(new NodeId(1, 'Token'), Binary, undefined, garbage)],
    [
      'with the id of an anonymous token in another namespace',
      new ExtensionObject(new NodeId(1, anonymousId), Binary, createAnonymousToken().data),
    ],
    ['with a malformed anonymous body', new ExtensionObject(new NodeId(0, anonymousId), Binary, undefined, garbage)],
    ['with a malformed user name body', new ExtensionObject(new NodeId(0, userNameId), Binary, undefined, garbage)],
    ['with an empty body', new ExtensionObject(new NodeId(0, userNameId), Binary, undefined, new Uint8Array(0))],
    ['of a user without a body', new ExtensionObject(new NodeId(0, userNameId), None)],
    [
      'encoded as XML',
      new ExtensionObject(new NodeId(0, new AnonymousIdentityToken().getXmlEncodingId()), Xml, undefined, '<Token/>'),
    ],
    ['with XML instead of binary data', new ExtensionObject(new NodeId(0, anonymousId), Xml, undefined, '<Token/>')],
    ['of a type that is not offered', ExtensionObject.newBinary(Object.assign(new X509IdentityToken(), { policyId: 'x', certificateData: null }))],
  ])('answers a token %s with BadIdentityTokenInvalid', async (_name, token) => {
    const response = await activate(token)

    // A ServiceFault replaces the response if the service fails (OPC 10000-4 §5.3).
    expect(response).toBeInstanceOf(ServiceFault)
    expect((response as ServiceFault).responseHeader).toMatchObject({
      serviceResult: StatusCode.BadIdentityTokenInvalid,
      requestHandle: REQUEST_HANDLE,
    })

    expect(await activate(createAnonymousToken())).toBeInstanceOf(ActivateSessionResponse)
  })

  it.each([
    ['a null token', new NodeId(0, 0)],
    ['an anonymous token without a body', new NodeId(0, anonymousId)],
  ])('accepts %s as anonymous', async (_name, typeId) => {
    expect(await activate(new ExtensionObject(typeId, None))).toBeInstanceOf(ActivateSessionResponse)
  })
})

it('logs why a token was refused, but not its content', async () => {
  const records: LogRecord[] = []
  initLoggerProvider(new LoggerFactory({ defaultLevel: 'TRACE', sink: { log: (record) => records.push(record) } }))
  const token = new UserNameIdentityToken()
  token.policyId = 'username'
  token.userName = 'alice'
  token.password = new TextEncoder().encode('secret')
  token.encryptionAlgorithm = null
  const malformed = new TextEncoder().encode('secret')
  const service = new SessionService(new SessionManager(configuration), configuration, ['opc.wss://localhost/opcua'])
  const session = await service.createSession(new CreateSessionRequest(), 1)

  for (const userIdentityToken of [
    ExtensionObject.newBinary(token),
    new ExtensionObject(new NodeId(0, userNameId), Binary, undefined, malformed),
  ]) {
    records.length = 0
    const request = new ActivateSessionRequest()
    request.requestHeader = createHeader()
    request.requestHeader.authenticationToken = session.authenticationToken
    request.userIdentityToken = userIdentityToken
    await service.activateSession(request, 1)

    const output = JSON.stringify(records)
    expect(output).toContain('identity token')
    expect(output).toContain(`i=${userNameId}`)
    for (const secret of ['secret', 'alice', [...malformed].join(), toBase64(malformed)]) {
      expect(output).not.toContain(secret)
    }
  }
})

function toBase64(value: Uint8Array): string {
  return Buffer.from(value).toString('base64')
}

it('still refuses other malformed messages', () => {
  const requestHeader = createHeader()
  const encoded = configuration.encoder.encode(
    Object.assign(new GetEndpointsRequest(), {
      requestHeader, endpointUrl: null, localeIds: [], profileUris: [],
    }),
    'binary',
  ) as Uint8Array

  expect(() => configuration.decoder.decode(encoded, 'binary')).not.toThrow()
  expect(() => configuration.decoder.decode(encoded.slice(0, -1), 'binary')).toThrow()
})
