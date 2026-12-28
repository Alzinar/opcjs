/**
 * A request that may change something is never sent again once it may have reached the server: it
 * has no way to recognise the repetition (OPC 10000-4 §5.11.4 and §5.12.2).
 */
import {
  ActivateSessionResponse,
  CallRequest,
  CancelRequest,
  ChannelClosedError,
  CreateMonitoredItemsRequest,
  CreateSubscriptionRequest,
  DeleteSubscriptionsRequest,
  type IOpcType,
  NodeId,
  ReadRequest,
  SecureChannelError,
  ServiceError,
  StatusCode,
  WriteRequest,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { SubscriptionHandlerEntry } from '../src/subscription/subscriptionHandlerEntry.js'
import { UserIdentity } from '../src/userIdentity.js'
import {
  createSilentLoggerFactory,
  ENDPOINT_URL,
  FakeServer,
  SUBSCRIPTION_ID,
  withHeader,
} from './fakeServer.js'

const nodeId = NodeId.newNumeric(0, 2258)
const neverAnswer = () => new Promise<never>(() => undefined)

let server: FakeServer
let client: Client

function countRequests(type: new () => IOpcType): number {
  return server.requests.filter((request) => request instanceof type).length
}

beforeEach(async () => {
  vi.useFakeTimers()
  server = new FakeServer()
  const configuration = ConfigurationClient.getSimple('test', 'test', createSilentLoggerFactory())
  client = new Client(ENDPOINT_URL, configuration, UserIdentity.newAnonymous())
  Object.assign(client, {
    openSessionChannel: async () => server.openConnection(),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
  await client.connect()
  // Long enough for the connection to count as stable, so that it is replaced at once.
  await vi.advanceTimersByTimeAsync(5_000)
})

afterEach(async () => {
  await client.disconnect({ force: true })
  vi.useRealTimers()
})

type Handler = FakeServer['onWrite']

const services: [string, new () => IOpcType, () => Promise<unknown>, (handler: Handler) => void][] = [
  [
    'write()',
    WriteRequest,
    () => client.write(nodeId, 'value'),
    (handler) => (server.onWrite = handler),
  ],
  [
    'callMethod()',
    CallRequest,
    () => client.callMethod(nodeId, nodeId),
    (handler) => (server.onCall = handler),
  ],
]

describe.each(services)('%s', (_name, type, send, handleWith) => {
  /** Lets `failure` happen while the server is working on the first request. */
  async function interrupt(failure: () => void): Promise<Error> {
    const { onWrite, onCall } = server
    handleWith(neverAnswer)
    const result = send().then(
      () => new Error('unexpected success'),
      (error: Error) => error,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(countRequests(type)).toBe(1)
    Object.assign(server, { onWrite, onCall })
    failure()
    await vi.advanceTimersByTimeAsync(0)
    return result
  }

  it.each([
    ['network', new ChannelClosedError('reset by peer')],
    ['server', new SecureChannelError('shutting down', StatusCode.BadTcpServerTooBusy)],
  ])('is not repeated if the %s ends the connection before the answer', async (_reason, lost) => {
    const error = await interrupt(() => server.openChannels[0].lose(lost))

    expect(error).toMatchObject({ name: 'RequestAbandonedError', cause: lost })
    expect(error.message).toMatch(/unknown/)
    expect(countRequests(type)).toBe(1)
    // The client reconnects nevertheless, with the same Session.
    expect(server.openChannels).toHaveLength(1)
    expect(server.channels).toHaveLength(2)
    expect(server.openSessions.size).toBe(1)
  })

  it('is not repeated if disconnect() ends the connection before the answer', async () => {
    const error = await interrupt(() => void client.disconnect({ force: true }))

    expect(error).toMatchObject({
      name: 'RequestAbandonedError',
      cause: { message: 'The client was disconnected.' },
    })
    expect(countRequests(type)).toBe(1)
    expect(server.channels).toHaveLength(1)
  })

  it('is not repeated if the server closes the Session before the answer', async () => {
    // The Server answers all outstanding requests of a terminated Session with this code, however
    // far it got with them (OPC 10000-4 §5.7.2.1).
    const closed = new ServiceError('closed', StatusCode.BadSessionClosed)
    server.openSessions.clear()
    handleWithFault(closed)

    await expect(send()).rejects.toMatchObject({ name: 'RequestAbandonedError', cause: closed })
    await vi.advanceTimersByTimeAsync(0)

    expect(countRequests(type)).toBe(1)
    expect(server.openSessions.size).toBe(1)
  })

  /** Unlike the default, this also answers requests of unknown Sessions. */
  function handleWithFault(error: ServiceError): void {
    const handle = server.handle.bind(server)
    let isFirst = true
    server.handle = async (request) => {
      if (request instanceof type && isFirst) {
        isFirst = false
        throw error
      }
      return handle(request)
    }
  }

  it('is sent once the connection is back if it was lost before', async () => {
    server.openChannels[0].lose()

    await send()

    expect(countRequests(type)).toBe(1)
    expect(server.channels).toHaveLength(2)
  })

  it('is not sent a third time if that attempt is interrupted as well', async () => {
    server.openChannels[0].lose()
    handleWith(async () => {
      server.openChannels[0].lose()
      return neverAnswer()
    })

    await expect(send()).rejects.toMatchObject({ name: 'RequestAbandonedError' })
    await vi.advanceTimersByTimeAsync(5_000)

    expect(countRequests(type)).toBe(1)
    expect(server.openChannels).toHaveLength(1)
  })

  it('fails with the reason if it was not sent and the server cannot be reached', async () => {
    const lost = new ChannelClosedError('reset by peer')
    server.openChannels[0].lose(lost)
    Object.assign(client, {
      openSessionChannel: () => Promise.reject(new ChannelClosedError('unreachable')),
    })

    await expect(send()).rejects.toBe(lost)
    expect(countRequests(type)).toBe(0)
  })

  it.each([
    ['BadSessionIdInvalid', StatusCode.BadSessionIdInvalid],
    ['BadSessionNotActivated', StatusCode.BadSessionNotActivated],
    ['BadSecureChannelIdInvalid', StatusCode.BadSecureChannelIdInvalid],
  ])('is repeated after %s, which proves that it was not executed', async (_code, statusCode) => {
    handleWithFault(new ServiceError('refused', statusCode))

    await send()

    expect(countRequests(type)).toBe(2)
  })

  it.each([
    ['BadUserAccessDenied', StatusCode.BadUserAccessDenied],
    ['BadInternalError', StatusCode.BadInternalError],
    ['BadTimeout', StatusCode.BadTimeout],
  ])('passes on the answer %s without a reconnect', async (_code, statusCode) => {
    const refused = new ServiceError('refused', statusCode)
    handleWithFault(refused)

    await expect(send()).rejects.toBe(refused)
    await vi.advanceTimersByTimeAsync(5_000)

    expect(countRequests(type)).toBe(1)
    expect(server.channels).toHaveLength(1)
  })
})

it('read() is repeated if the connection is lost before the answer', async () => {
  const { onRead } = server
  server.onRead = async () => {
    server.onRead = onRead
    server.openChannels[0].lose()
    return neverAnswer()
  }
  server.requests.length = 0

  expect(await client.read([nodeId])).toEqual([])

  expect(countRequests(ReadRequest)).toBeGreaterThanOrEqual(2)
  expect(server.openSessions.size).toBe(1)
})

it('subscribe() is not repeated if the connection is lost before the answer', async () => {
  const handle = server.handle.bind(server)
  const lost = new ChannelClosedError('reset by peer')
  server.handle = async (request) => {
    if (!(request instanceof CreateSubscriptionRequest)) return handle(request)
    server.openChannels[0].lose(lost)
    return neverAnswer()
  }

  await expect(client.subscribe([nodeId], () => undefined)).rejects.toMatchObject({
    name: 'RequestAbandonedError',
    cause: lost,
  })

  expect(countRequests(CreateSubscriptionRequest)).toBe(1)
})

it('subscribe() is not repeated if the connection is lost before it is complete', async () => {
  const handle = server.handle.bind(server)
  server.handle = async (request) => {
    if (request instanceof CreateSubscriptionRequest) {
      // The connection is lost when the client reads the response, so the next request, which
      // creates the monitored items, cannot be sent any more.
      return Object.defineProperty(await handle(request), 'subscriptionId', {
        get: () => {
          server.openChannels[0]?.lose()
          return SUBSCRIPTION_ID
        },
      })
    }
    return handle(request)
  }

  const result = expect(client.subscribe([nodeId], () => undefined)).rejects.toMatchObject({
    name: 'RequestAbandonedError',
  })
  await vi.advanceTimersByTimeAsync(5_000)

  await result
  expect(countRequests(CreateSubscriptionRequest)).toBe(1)
  expect(server.openChannels).toHaveLength(1)
})

it.each([
  ['BadSecureChannelIdInvalid', StatusCode.BadSecureChannelIdInvalid],
  ['BadSessionNotActivated', StatusCode.BadSessionNotActivated],
  ['BadSessionIdInvalid', StatusCode.BadSessionIdInvalid],
  ['BadSessionClosed', StatusCode.BadSessionClosed],
])('subscribe() is not repeated if %s refuses the monitored items', async (_code, statusCode) => {
  // This only proves that no monitored items were created. The Subscription exists already.
  const refused = new ServiceError('refused', statusCode)
  const handle = server.handle.bind(server)
  let isRefusing = true
  server.handle = async (request) => {
    const needsSubscription =
      request instanceof CreateMonitoredItemsRequest || request instanceof DeleteSubscriptionsRequest
    if (needsSubscription && isRefusing) throw refused
    return handle(request)
  }

  await expect(client.subscribe([nodeId], () => undefined)).rejects.toMatchObject({
    name: 'RequestAbandonedError',
    cause: { statusCode },
  })
  isRefusing = false
  await vi.advanceTimersByTimeAsync(5_000)

  expect(countRequests(CreateSubscriptionRequest)).toBe(1)
  expect(countRequests(CreateMonitoredItemsRequest)).toBe(1)
  // The client can be used again at once.
  await client.write(nodeId, 'value')
  expect(server.openChannels).toHaveLength(1)
})

describe('is not repeated and has an unknown outcome if the connection is lost:', () => {
  const lost = new ChannelClosedError('reset by peer')

  /** Loses the connection while the server is working on a request of `type`. */
  async function expectAbandoned(type: new () => IOpcType, send: () => Promise<unknown>) {
    const handle = server.handle.bind(server)
    let count = 0
    server.handle = async (request) => {
      if (!(request instanceof type)) return handle(request)
      count++
      server.openChannels[0].lose(lost)
      return neverAnswer()
    }

    await expect(send()).rejects.toMatchObject({ name: 'RequestAbandonedError', cause: lost })
    await vi.advanceTimersByTimeAsync(5_000)

    expect(count).toBe(1)
  }

  it('cancel()', () => expectAbandoned(CancelRequest, () => client.cancel(1)))

  it('subscription.delete()', async () => {
    const subscription = await client.subscribe([nodeId], () => undefined)

    await expectAbandoned(DeleteSubscriptionsRequest, () => subscription.delete())
  })

  it('subscription.conditionRefresh()', async () => {
    const subscription = await client.subscribeEvent([nodeId], () => undefined)

    await expectAbandoned(CallRequest, () => subscription.conditionRefresh())
  })

  it.each([
    ['createMonitoredItems()', 'createMonitoredItems', false],
    ['createEventMonitoredItems()', 'createEventMonitoredItems', true],
  ] as const)('%s', async (_name, method, isEvent) => {
    const service = new MonitoredItemService(NodeId.newNumeric(0, 101), server.openChannels[0])
    const entry = new SubscriptionHandlerEntry(SUBSCRIPTION_ID, 1, nodeId, () => undefined, isEvent)

    await expectAbandoned(CreateMonitoredItemsRequest, () =>
      service[method](SUBSCRIPTION_ID, [entry], undefined),
    )
  })
})

it('subscribe() is repeated with a new Session if the previous one has expired', async () => {
  server.openSessions.clear()

  const { subscriptionId } = await client.subscribe([nodeId], () => undefined)

  expect(subscriptionId).toBe(SUBSCRIPTION_ID)
  expect(server.openSessions.size).toBe(1)
})

it('writes during a reconnect are sent once after it', async () => {
  server.openChannels[0].lose()
  server.onActivate = async () => {
    await new Promise((resolve) => setTimeout(resolve, 100))
    return withHeader(new ActivateSessionResponse())
  }

  const writes = Promise.all([client.write(nodeId, 'a'), client.write(nodeId, 'b')])
  await vi.advanceTimersByTimeAsync(1_000)
  await writes

  expect(countRequests(WriteRequest)).toBe(2)
  expect(server.channels).toHaveLength(2)
})
