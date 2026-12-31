/** Requests with more operations than the server accepts in one are split (OPC 10000-5 §6.3.11). */
import {
  CreateMonitoredItemsRequest,
  CreateMonitoredItemsResponse,
  DataValue,
  DeleteSubscriptionsRequest,
  type IOpcType,
  MonitoredItemCreateResult,
  NodeId,
  ReadRequest,
  ReadResponse,
  ServiceError,
  StatusCode,
  uaUint32,
  Variant,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'
import { createSilentLoggerFactory, ENDPOINT_URL, FakeServer, withHeader } from './fakeServer.js'

const MAX_NODES_PER_READ = 11705
const MAX_MONITORED_ITEMS_PER_CALL = 11714

const makeNodeIds = (count: number): NodeId[] =>
  Array.from({ length: count }, (_, index) => NodeId.newNumeric(1, index))

let server: FakeServer
let client: Client
/** Values of the limits; a server without one answers `BadNodeIdUnknown`. */
let limits: Map<number, number>
/** Fails reads of application nodes, or of the limits. */
let failRead: (request: ReadRequest) => void
let answerItems: (request: CreateMonitoredItemsRequest) => IOpcType

function readNode({ namespace, identifier }: NodeId): DataValue {
  const value = namespace === 1 ? (identifier as number) : limits.get(identifier as number)
  return value === undefined
    ? new DataValue(undefined, StatusCode.BadNodeIdUnknown)
    : new DataValue(Variant.newFrom(uaUint32(value)))
}

function getReads(namespace: number): ReadRequest[] {
  return server.requests.filter(
    (request): request is ReadRequest =>
      request instanceof ReadRequest && request.nodesToRead[0]?.nodeId.namespace === namespace,
  )
}

const getReadSizes = (): number[] => getReads(1).map(({ nodesToRead }) => nodesToRead.length)

const countLimitReads = (id: number): number =>
  getReads(0).filter(({ nodesToRead }) => nodesToRead[0].nodeId.identifier === id).length

const getItemRequests = (): CreateMonitoredItemsRequest[] =>
  server.requests.filter((request) => request instanceof CreateMonitoredItemsRequest)

beforeEach(async () => {
  limits = new Map([
    [MAX_NODES_PER_READ, 3],
    [MAX_MONITORED_ITEMS_PER_CALL, 2],
  ])
  failRead = () => undefined
  answerItems = ({ itemsToCreate }) =>
    Object.assign(withHeader(new CreateMonitoredItemsResponse()), {
      results: itemsToCreate.map(() => new MonitoredItemCreateResult()),
    })
  server = new FakeServer()
  server.onRead = async (request) => {
    failRead(request as ReadRequest)
    const results = (request as ReadRequest).nodesToRead.map(({ nodeId }) => readNode(nodeId))
    return Object.assign(withHeader(new ReadResponse()), { results })
  }
  const handle = server.handle.bind(server)
  server.handle = async (request) =>
    request instanceof CreateMonitoredItemsRequest ? answerItems(request) : handle(request)

  const configuration = ConfigurationClient.getSimple('test', 'test', createSilentLoggerFactory())
  client = new Client(ENDPOINT_URL, configuration, UserIdentity.newAnonymous())
  Object.assign(client, {
    openSessionChannel: async () => server.openConnection(),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
  await client.connect()
})

afterEach(() => client.disconnect({ force: true }))

describe('read()', () => {
  it('splits a large request and returns the results in order', async () => {
    const results = await client.read(makeNodeIds(8))

    expect(getReadSizes()).toEqual([3, 3, 2])
    expect(results.map(({ value }) => (value as Variant).value)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it.each([1, 2, 3])('sends %i nodes in one request', async (count) => {
    expect(await client.read(makeNodeIds(count))).toHaveLength(count)
    expect(getReadSizes()).toEqual([count])
  })

  it('does not ask for the limit before a request for a single node', async () => {
    await client.read(makeNodeIds(1))

    expect(countLimitReads(MAX_NODES_PER_READ)).toBe(0)
  })

  it('asks for the limit once per Session', async () => {
    await client.read(makeNodeIds(4))
    await client.read(makeNodeIds(4))
    expect(countLimitReads(MAX_NODES_PER_READ)).toBe(1)

    limits.set(MAX_NODES_PER_READ, 2)
    server.openSessions.clear()
    await client.read(makeNodeIds(1))
    await client.read(makeNodeIds(4))

    expect(countLimitReads(MAX_NODES_PER_READ)).toBe(2)
    expect(getReadSizes().slice(-2)).toEqual([2, 2])
  })

  it.each([
    ['does not report a limit', () => limits.clear()],
    ['reports 0', () => limits.set(MAX_NODES_PER_READ, 0)],
    [
      'refuses to read the limit',
      () =>
        (failRead = ({ nodesToRead }) => {
          if (nodesToRead[0].nodeId.namespace === 1) return
          throw new ServiceError('refused', StatusCode.BadUserAccessDenied)
        }),
    ],
  ])('does not split if the server %s', async (_name, prepare) => {
    prepare()

    expect(await client.read(makeNodeIds(8))).toHaveLength(8)
    expect(getReadSizes()).toEqual([8])
  })

  it('uses the same requestHandle for all requests', async () => {
    const promise = client.read(makeNodeIds(8))
    await promise

    const handles = [...getReads(0), ...getReads(1)]
      .filter(({ nodesToRead }) => nodesToRead[0].nodeId.identifier !== 2255)
      .map(({ requestHeader }) => requestHeader.requestHandle)
    expect(handles).toEqual(new Array(4).fill(promise.requestHandle))
  })

  it.each([
    ['the limit is read', 0, []],
    ['the first part is read', 1, [3]],
  ])('sends nothing more if it is cancelled while %s', async (_name, namespace, sizes) => {
    failRead = ({ nodesToRead }) => {
      if (nodesToRead[0].nodeId.namespace !== namespace) return
      throw new ServiceError('cancelled', StatusCode.BadRequestCancelledByClient)
    }

    await expect(client.read(makeNodeIds(8))).rejects.toMatchObject({
      statusCode: StatusCode.BadRequestCancelledByClient,
    })
    expect(getReadSizes()).toEqual(sizes)
  })

  it('starts again on a new Session if the Session expires between two requests', async () => {
    failRead = () => {
      if (getReadSizes().length === 2) server.openSessions.clear()
    }

    const results = await client.read(makeNodeIds(8))

    expect(results.map(({ value }) => (value as Variant).value)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('fails if results are missing, as the others would belong to the wrong nodes', async () => {
    const { onRead } = server
    server.onRead = async (request) => {
      const response = (await onRead(request)) as ReadResponse
      if (getReadSizes().length === 1) response.results.pop()
      return response
    }

    await expect(client.read(makeNodeIds(8))).rejects.toThrow('2 results for 3 Nodes')
  })
})

describe('subscribe()', () => {
  it('splits a large request and reports the refused items of all parts', async () => {
    answerItems = ({ itemsToCreate }) =>
      Object.assign(withHeader(new CreateMonitoredItemsResponse()), {
        results: itemsToCreate.map(({ itemToMonitor }) =>
          Object.assign(new MonitoredItemCreateResult(), {
            statusCode:
              (itemToMonitor.nodeId.identifier as number) % 3 === 0
                ? StatusCode.BadNodeIdUnknown
                : StatusCode.Good,
          }),
        ),
      })
    const nodeIds = makeNodeIds(5)

    const { failedItems } = await client.subscribe(nodeIds, () => undefined)

    expect(getItemRequests().map(({ itemsToCreate }) => itemsToCreate.length)).toEqual([2, 2, 1])
    expect(failedItems).toEqual(
      [nodeIds[0], nodeIds[3]].map((id) => ({ id, statusCode: StatusCode.BadNodeIdUnknown })),
    )
    const handles = getItemRequests().flatMap(({ itemsToCreate }) =>
      itemsToCreate.map(({ requestedParameters }) => requestedParameters.clientHandle),
    )
    expect(new Set(handles).size).toBe(5)
  })

  it('deletes the subscription if one of the requests fails', async () => {
    const accept = answerItems
    answerItems = (request) => {
      if (getItemRequests().length === 2) {
        throw new ServiceError('refused', StatusCode.BadOutOfMemory)
      }
      return accept(request)
    }

    await expect(client.subscribe(makeNodeIds(5), () => undefined)).rejects.toMatchObject({
      statusCode: StatusCode.BadOutOfMemory,
    })
    expect(getItemRequests()).toHaveLength(2)
    expect(server.requests.some((request) => request instanceof DeleteSubscriptionsRequest)).toBe(true)
  })
})

it('subscribeEvent() splits a large request', async () => {
  await client.subscribeEvent(makeNodeIds(3), () => undefined)

  expect(getItemRequests().map(({ itemsToCreate }) => itemsToCreate.length)).toEqual([2, 1])
})
