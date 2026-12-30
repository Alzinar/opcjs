/** Explanations of errors that a client asks for with `returnDiagnostics` (OPC 10000-4 §7.12 and §7.32). */
import {
  CallMethodResult,
  CallRequest,
  CallResponse,
  DataValue,
  DiagnosticInfo,
  NodeId,
  ReadRequest,
  ReadResponse,
  StatusCode,
  uaInt32,
  Variant,
} from 'opcjs-base'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'
import { createSilentLoggerFactory, ENDPOINT_URL, FakeServer, withHeader } from './fakeServer.js'

const OPERATION_TEXT = 0x40
const nodeId = NodeId.newNumeric(1, 5)

let server: FakeServer
let client: Client

function getLastRequest<T extends ReadRequest | CallRequest>(requestClass: new () => T): T {
  const [request] = server.requests.filter(sent => sent instanceof requestClass).reverse()
  return request as unknown as T
}

beforeEach(async () => {
  server = new FakeServer()
  client = new Client(
    ENDPOINT_URL, ConfigurationClient.getSimple('test', 'test', createSilentLoggerFactory()), UserIdentity.newAnonymous(),
  )
  Object.assign(client, {
    openSessionChannel: async () => server.openConnection(),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
  await client.connect()
})

afterEach(() => client.disconnect({ force: true }))

it('read() returns the texts of the values that could not be read', async () => {
  server.onRead = async (request) => {
    const isKnown = (request as ReadRequest).nodesToRead.map(node => node.nodeId.identifier === nodeId.identifier)
    const response = Object.assign(withHeader(new ReadResponse()), {
      results: isKnown.map(known => known
        ? new DataValue(Variant.newFrom(uaInt32(1)))
        : new DataValue(undefined, StatusCode.BadNodeIdUnknown)),
      diagnosticInfos: isKnown.map(known => new DiagnosticInfo(known ? {} : { localizedText: 0 })),
    })
    response.responseHeader.stringTable = ['There is no such node']
    return response
  }

  const results = await client.read([nodeId, NodeId.newNumeric(1, 6)], { returnDiagnostics: OPERATION_TEXT })

  expect(results.map(({ diagnostics }) => diagnostics?.localizedText)).toEqual([undefined, 'There is no such node'])
  expect(getLastRequest(ReadRequest).requestHeader.returnDiagnostics).toBe(OPERATION_TEXT)
})

it('callMethod() returns the text of a failed call', async () => {
  server.onCall = async () => {
    const response = Object.assign(withHeader(new CallResponse()), {
      results: [Object.assign(new CallMethodResult(), { statusCode: StatusCode.BadInvalidState, outputArguments: [] })],
      diagnosticInfos: [new DiagnosticInfo({ localizedText: 0, additionalInfo: 'pump 7' })],
    })
    response.responseHeader.stringTable = ['The tank is empty']
    return response
  }

  const { diagnostics } = await client.callMethod(nodeId, nodeId, [], { returnDiagnostics: OPERATION_TEXT })

  expect(diagnostics).toMatchObject({ localizedText: 'The tank is empty', additionalInfo: 'pump 7' })
  expect(getLastRequest(CallRequest).requestHeader.returnDiagnostics).toBe(OPERATION_TEXT)
})
