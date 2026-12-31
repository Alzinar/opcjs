/**
 * The client keeps reconnecting on its own while the server may accept it again, and tells the
 * application when it stops doing so (OPC 10000-4 §5.7.2.3, §5.7.3.3, §6.7 and OPC 10000-6 §7.1.5).
 */
import {
  ChannelClosedError,
  CreateSessionRequest,
  CreateSubscriptionRequest,
  DeleteSubscriptionsRequest,
  ExtensionObject,
  NodeId,
  NotificationMessage,
  PublishRequest,
  PublishResponse,
  RequestTimeoutError,
  SecureChannelError,
  ServiceError,
  StatusChangeNotification,
  StatusCode,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'
import { ENDPOINT_URL, FakeServer, SUBSCRIPTION_ID, withHeader } from './fakeServer.js'

const KEEP_ALIVE_INTERVAL_MS = 1_000_000
const nodeId = NodeId.newNumeric(0, 2258)
const lost = new ChannelClosedError('connection lost')

let server: FakeServer
let client: Client
let configuration: ConfigurationClient
let logError: Mock
let onRecoveryFailed: Mock
/** Refuses to open a channel, if set. */
let channelRefusal: Error | undefined
/** When the client tried to open a channel, in ms since the last {@link loseConnection}. */
let attemptTimes: number[]
let lostAt: number

/** The connection ends, and a Publish request or the keep-alive notices it. */
async function loseConnection(): Promise<void> {
  lostAt = Date.now()
  attemptTimes = []
  server.openChannels[0].lose(lost)
  if (!(client as unknown as { subscriptionHandler: { hasEntries(): boolean } }).subscriptionHandler.hasEntries()) {
    ;(client as unknown as { handlePublishLoopError(): void }).handlePublishLoopError()
  }
  await vi.advanceTimersByTimeAsync(0)
}

function refuse(statusCode: StatusCode) {
  return () => Promise.reject(new ServiceError('refused', statusCode))
}

function subscribe() {
  return client.subscribe([nodeId], () => undefined, {
    requestedPublishingInterval: 1_000,
    requestedMaxKeepAliveCount: 100_000,
  })
}

beforeEach(async () => {
  vi.useFakeTimers()
  server = new FakeServer()
  logError = vi.fn()
  const logger = new Proxy({}, { get: (_target, level) => (level === 'error' ? logError : () => undefined) })
  configuration = ConfigurationClient.getSimple('test', 'test', { getLogger: () => logger } as never)
  configuration.keepAliveIntervalMs = KEEP_ALIVE_INTERVAL_MS
  configuration.minReconnectDelayMs = 1_000
  configuration.maxReconnectDelayMs = 8_000
  channelRefusal = undefined
  attemptTimes = []
  client = new Client(ENDPOINT_URL, configuration, UserIdentity.newAnonymous())
  onRecoveryFailed = vi.fn()
  client.onRecoveryFailed = onRecoveryFailed
  Object.assign(client, {
    openSessionChannel: async () => {
      attemptTimes.push(Date.now() - lostAt)
      if (channelRefusal) throw channelRefusal
      return server.openConnection()
    },
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
  await client.connect()
  // Long enough for the connection to count as stable.
  await vi.advanceTimersByTimeAsync(60_000)
})

afterEach(async () => {
  await client.disconnect({ force: true })
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
})

describe('a server that refuses temporarily', () => {
  it('is contacted again with a growing delay until it accepts', async () => {
    channelRefusal = new ChannelClosedError('unreachable')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(23_500)

    expect(attemptTimes).toEqual([0, 1_000, 3_000, 7_000, 15_000, 23_000])

    channelRefusal = undefined
    await vi.advanceTimersByTimeAsync(8_000)
    expect(server.openChannels).toHaveLength(1)
    expect(server.openSessions.size).toBe(1)
    await vi.advanceTimersByTimeAsync(100_000)
    expect(attemptTimes).toHaveLength(7)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })

  it.each([
    ['a timeout', new RequestTimeoutError('no answer')],
    ['BadTcpServerTooBusy', new SecureChannelError('busy', StatusCode.BadTcpServerTooBusy)],
    ['BadTcpNotEnoughResources', new SecureChannelError('busy', StatusCode.BadTcpNotEnoughResources)],
    ['BadTimeout', new SecureChannelError('busy', StatusCode.BadTimeout)],
  ])('does not end the reconnects by %s while the channel is opened', async (_name, refusal) => {
    channelRefusal = refusal
    await loseConnection()
    await vi.advanceTimersByTimeAsync(60_000)
    channelRefusal = undefined
    await vi.advanceTimersByTimeAsync(8_000)

    expect(server.openChannels).toHaveLength(1)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })

  it.each([
    ['BadTooManySessions', StatusCode.BadTooManySessions],
    ['BadServerTooBusy', StatusCode.BadServerTooBusy],
    ['BadResourceUnavailable', StatusCode.BadResourceUnavailable],
    ['BadOutOfMemory', StatusCode.BadOutOfMemory],
    ['BadServerHalted', StatusCode.BadServerHalted],
    ['BadShutdown', StatusCode.BadShutdown],
  ])('does not end the reconnects by answering CreateSession with %s', async (_name, statusCode) => {
    const { onCreate } = server
    server.openSessions.clear()
    server.onCreate = refuse(statusCode)
    await loseConnection()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(attemptTimes.length).toBeGreaterThan(5)
    server.onCreate = onCreate
    await vi.advanceTimersByTimeAsync(8_000)

    expect(server.openChannels).toHaveLength(1)
    expect(server.openSessions.size).toBe(1)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })

  it('does not make the client replace a Session that still exists', async () => {
    const { onActivate } = server
    await subscribe()
    server.onActivate = refuse(StatusCode.BadServerTooBusy)
    await loseConnection()
    await vi.advanceTimersByTimeAsync(10_000)
    server.onActivate = onActivate
    server.requests.length = 0
    await vi.advanceTimersByTimeAsync(8_000)

    expect(server.openSessions.size).toBe(1)
    expect(server.requests.some((request) => request instanceof CreateSessionRequest)).toBe(false)
    // The subscription continues.
    expect(server.requests.some((request) => request instanceof PublishRequest)).toBe(true)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })

  it('is contacted at once by a request, which does not postpone the next retry', async () => {
    channelRefusal = new ChannelClosedError('unreachable')
    await loseConnection()
    for (let count = 0; count < 5; count++) {
      await vi.advanceTimersByTimeAsync(100)
      await expect(client.read([nodeId])).rejects.toThrow('connection lost')
    }
    await vi.advanceTimersByTimeAsync(3_000)

    expect(attemptTimes).toEqual([0, 100, 200, 300, 400, 500, 1_000, 3_000])
  })

  it('is not contacted any more after a request has reconnected', async () => {
    channelRefusal = new ChannelClosedError('unreachable')
    await loseConnection()
    channelRefusal = undefined
    await client.read([nodeId])
    await vi.advanceTimersByTimeAsync(60_000)

    expect(attemptTimes).toEqual([0, 0])
    expect(server.openChannels).toHaveLength(1)
  })
})

it('a connection that is lost again and again is replaced with a growing delay', async () => {
  await loseConnection()
  expect(server.openChannels).toHaveLength(1)
  const start = lostAt
  const times: number[] = []
  for (let elapsed = 0; elapsed < 20_000; elapsed += 100) {
    await vi.advanceTimersByTimeAsync(100)
    if (server.openChannels.length > 0) {
      times.push(Date.now() - start)
      await loseConnection()
    }
  }

  expect(times.length).toBeGreaterThan(2)
  expect(times.length).toBeLessThan(6)
})

it('connect() starts over with the delays', async () => {
  channelRefusal = new ChannelClosedError('unreachable')
  await loseConnection()
  await vi.advanceTimersByTimeAsync(20_000)
  channelRefusal = undefined
  await client.connect()
  await vi.advanceTimersByTimeAsync(1_500)

  await loseConnection()

  expect(attemptTimes).toEqual([0])
})

describe('a server that refuses for good', () => {
  const refusals: [string, StatusCode][] = [
    ['BadIdentityTokenRejected', StatusCode.BadIdentityTokenRejected],
    ['BadIdentityTokenInvalid', StatusCode.BadIdentityTokenInvalid],
    ['BadUserAccessDenied', StatusCode.BadUserAccessDenied],
    ['BadSecurityPolicyRejected', StatusCode.BadSecurityPolicyRejected],
    ['BadInternalError', StatusCode.BadInternalError],
  ]

  it.each(refusals)('is not contacted again after %s, which is reported', async (_name, code) => {
    server.onActivate = refuse(code)
    await loseConnection()
    await vi.advanceTimersByTimeAsync(100_000)

    expect(attemptTimes).toEqual([0])
    expect(onRecoveryFailed).toHaveBeenCalledOnce()
    expect(onRecoveryFailed).toHaveBeenCalledWith({
      affected: 'connection',
      error: expect.objectContaining({ statusCode: code }) as Error,
    })
  })

  it.each([
    ['its certificate check', new SecureChannelError('untrusted', StatusCode.BadCertificateUntrusted)],
    ['its security checks', new SecureChannelError('refused', StatusCode.BadSecurityChecksFailed)],
    ['endpoints that have changed', new Error('The endpoints have changed')],
  ])('is not contacted again because of %s', async (_name, refusal) => {
    channelRefusal = refusal
    await loseConnection()
    await vi.advanceTimersByTimeAsync(100_000)

    expect(attemptTimes).toEqual([0])
    expect(onRecoveryFailed).toHaveBeenCalledOnce()
    expect(onRecoveryFailed).toHaveBeenCalledWith({ affected: 'connection', error: refusal })
  })

  it('is reported only once, although requests try again', async () => {
    channelRefusal = new Error('refused')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)
    await expect(client.read([nodeId])).rejects.toThrow('connection lost')
    channelRefusal = new ChannelClosedError('unreachable')
    await expect(client.read([nodeId])).rejects.toThrow('connection lost')
    await vi.advanceTimersByTimeAsync(100_000)

    expect(attemptTimes).toHaveLength(3)
    expect(onRecoveryFailed).toHaveBeenCalledOnce()
  })

  it('is reported if a request is the first to notice', async () => {
    server.openChannels[0].lose(lost)
    channelRefusal = new Error('refused')

    await expect(client.read([nodeId])).rejects.toBe(lost)
    await vi.advanceTimersByTimeAsync(0)

    expect(onRecoveryFailed).toHaveBeenCalledOnce()
  })

  it('is monitored and reported again after a request has reconnected', async () => {
    channelRefusal = new Error('refused')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)
    channelRefusal = undefined
    await client.read([nodeId])
    await vi.advanceTimersByTimeAsync(60_000)
    channelRefusal = new Error('refused again')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)

    expect(onRecoveryFailed).toHaveBeenCalledTimes(2)
  })

  it('lets the application connect again from within the callback', async () => {
    channelRefusal = new Error('refused')
    let connected: Promise<void> | undefined
    onRecoveryFailed.mockImplementation(() => {
      channelRefusal = undefined
      connected = client.connect()
    })
    await loseConnection()
    await vi.advanceTimersByTimeAsync(6_000)
    await connected

    expect(connected).toBeDefined()
    expect(server.openChannels).toHaveLength(1)
    expect(onRecoveryFailed).toHaveBeenCalledOnce()
    await client.read([nodeId])
  })

  it('does no harm if the callback fails', async () => {
    onRecoveryFailed.mockImplementation(() => {
      throw new Error('error of the application')
    })
    channelRefusal = new Error('refused')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)
    expect(onRecoveryFailed).toHaveBeenCalledOnce()

    channelRefusal = undefined
    await client.read([nodeId])
    expect(server.openChannels).toHaveLength(1)
  })

  it('is logged as an error if there is no callback', async () => {
    client.onRecoveryFailed = undefined
    channelRefusal = new Error('refused')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('onRecoveryFailed'), channelRefusal)
  })
})

describe('the end of the connection is not reported', () => {
  it.each([
    ['disconnect()', () => client.disconnect()],
    ['a forced disconnect()', () => client.disconnect({ force: true })],
  ])('after %s', async (_name, disconnect) => {
    await subscribe()
    channelRefusal = new Error('refused')
    // The reconnect fails at the same time.
    const losing = loseConnection()
    const disconnecting = disconnect()
    await losing
    await vi.advanceTimersByTimeAsync(10_000)
    await disconnecting

    expect(onRecoveryFailed).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('if connect() fails', async () => {
    channelRefusal = new Error('refused')
    const connecting = client.connect().catch((error: Error) => error.message)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(await connecting).toBe('refused')
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })
})

describe('a server that shuts down', () => {
  const internals = () =>
    client as unknown as {
      handleServerShutdownDetected(): void
      computeReconnectDelayMs(): Promise<number>
    }

  it('is not contacted before the time it announced, and then until it is back', async () => {
    internals().computeReconnectDelayMs = async () => 10_000
    internals().handleServerShutdownDetected()
    await vi.advanceTimersByTimeAsync(0)
    channelRefusal = new ChannelClosedError('unreachable')
    await loseConnection()
    await vi.advanceTimersByTimeAsync(13_500)

    expect(attemptTimes).toEqual([10_000, 11_000, 13_000])

    channelRefusal = undefined
    await vi.advanceTimersByTimeAsync(4_000)
    expect(server.openChannels).toHaveLength(1)
  })

  it('is contacted again although onServerShutdown fails', async () => {
    client.onServerShutdown = () => {
      throw new Error('error of the application')
    }
    internals().computeReconnectDelayMs = async () => 10_000
    internals().handleServerShutdownDetected()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(attemptTimes).toHaveLength(2)
  })

  it('is not contacted at once if it comes back later than a timer can wait', async () => {
    internals().computeReconnectDelayMs = async () => 2 ** 31
    internals().handleServerShutdownDetected()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(attemptTimes).toHaveLength(1)
  })
})

it('the keep-alive notices that the Session has expired', async () => {
  server.openSessions.clear()
  await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)

  expect(server.openSessions.size).toBe(1)
  expect(onRecoveryFailed).not.toHaveBeenCalled()
})

it('a keep-alive that is answered after the Session was replaced has no effect', async () => {
  let fail: (error: Error) => void = () => undefined
  const internals = client as unknown as { attributeService: { ReadValue: () => Promise<unknown> } }
  internals.attributeService.ReadValue = () => new Promise((_resolve, reject) => (fail = reject))
  await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)
  const failLate = fail
  await loseConnection()
  expect(server.channels).toHaveLength(2)

  failLate(new ServiceError('expired', StatusCode.BadSessionIdInvalid))
  await vi.advanceTimersByTimeAsync(60_000)

  expect(server.channels).toHaveLength(2)
})

describe('subscriptions', () => {
  /** Answers the next Publish request with `answer`, and later ones never. */
  let publish: (answer: Promise<PublishResponse>) => void

  beforeEach(async () => {
    server.onPublish = () =>
      new Promise((resolve, reject) => {
        publish = (answer) => void answer.then(resolve, reject)
      })
    await subscribe()
    server.requests.length = 0
  })

  function expectSubscriptionsLost(error: unknown): void {
    expect(onRecoveryFailed).toHaveBeenCalledOnce()
    expect(onRecoveryFailed).toHaveBeenCalledWith({
      affected: 'subscriptions',
      subscriptionIds: [SUBSCRIPTION_ID],
      error,
    })
  }

  /** Makes the server refuse new subscriptions with this status. */
  function refuseSubscriptions(statusCode: StatusCode): void {
    const handle = server.handle.bind(server)
    server.handle = async (request) => {
      if (request instanceof CreateSubscriptionRequest) throw new ServiceError('refused', statusCode)
      return handle(request)
    }
  }

  it('that ended with their Session are created again', async () => {
    const onSubscriptionRestored = vi.fn()
    client.onSubscriptionRestored = onSubscriptionRestored
    server.openSessions.clear()
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)

    expect(onSubscriptionRestored).toHaveBeenCalledOnce()
    expect(server.requests.filter((request) => request instanceof CreateSubscriptionRequest)).toHaveLength(1)
    expect(server.requests.some((request) => request instanceof PublishRequest)).toBe(true)
    expect(server.openChannels).toHaveLength(1)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })

  it('that cannot be created again are reported', async () => {
    refuseSubscriptions(StatusCode.BadTooManySubscriptions)
    server.openSessions.clear()
    await loseConnection()
    await vi.advanceTimersByTimeAsync(60_000)

    expectSubscriptionsLost(expect.objectContaining({
      cause: expect.objectContaining({ statusCode: StatusCode.BadTooManySubscriptions }) as unknown,
    }))
    expect(server.openChannels).toHaveLength(1)
    expect(server.channels).toHaveLength(2)
  })

  it('can be created again from within the callback', async () => {
    let subscribed: Promise<unknown> | undefined
    onRecoveryFailed.mockImplementation(() => {
      server.requests.length = 0
      server.handle = FakeServer.prototype.handle
      subscribed = subscribe()
    })
    refuseSubscriptions(StatusCode.BadTooManySubscriptions)
    server.openSessions.clear()
    await loseConnection()
    await vi.advanceTimersByTimeAsync(0)
    await subscribed
    await vi.advanceTimersByTimeAsync(0)

    expect(subscribed).toBeDefined()
    expect(server.requests.some((request) => request instanceof PublishRequest)).toBe(true)
  })

  it('that end before the server has sent anything are reported, instead of trying it forever', async () => {
    const error = new ServiceError('none', StatusCode.BadNoSubscription)
    publish(Promise.reject(error))
    await vi.advanceTimersByTimeAsync(100_000)

    expectSubscriptionsLost(error)
    expect(server.channels).toHaveLength(1)
  })

  it('that the server ends are reported', async () => {
    const status = Object.assign(new StatusChangeNotification(), { status: StatusCode.BadTimeout })
    const message = Object.assign(new NotificationMessage(), {
      sequenceNumber: 1,
      publishTime: new Date(),
      notificationData: [new ExtensionObject(NodeId.newNumeric(0, 818), 1, status)],
    })
    const response = Object.assign(withHeader(new PublishResponse()), {
      subscriptionId: SUBSCRIPTION_ID,
      notificationMessage: message,
    })
    publish(Promise.resolve(response))
    await vi.advanceTimersByTimeAsync(0)

    expectSubscriptionsLost(expect.objectContaining({ statusCode: StatusCode.BadTimeout }))
  })

  it.each([
    ['BadServiceUnsupported', StatusCode.BadServiceUnsupported],
    ['BadUserAccessDenied', StatusCode.BadUserAccessDenied],
  ])('that the server refuses to report with %s are given up', async (_name, statusCode) => {
    const error = new ServiceError('refused', statusCode)
    publish(Promise.reject(error))
    await vi.advanceTimersByTimeAsync(100_000)

    expectSubscriptionsLost(error)
    // The connection still works. The server does not have to keep the subscriptions either.
    expect(server.channels).toHaveLength(1)
    const deletions = server.requests.filter((request) => request instanceof DeleteSubscriptionsRequest)
    expect(deletions).toHaveLength(1)
  })

  it('are continued after a temporary Publish error', async () => {
    publish(Promise.reject(new ServiceError('busy', StatusCode.BadServerTooBusy)))
    await vi.advanceTimersByTimeAsync(0)

    expect(server.channels).toHaveLength(2)
    expect(server.openSessions.size).toBe(1)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })

  it('need no more Publish requests than the server allows', async () => {
    // The client must not send another one before an outstanding one has been answered
    // (OPC 10000-4 §5.14.5.3).
    publish(Promise.reject(new ServiceError('enough', StatusCode.BadTooManyPublishRequests)))
    await vi.advanceTimersByTimeAsync(100_000)

    expect(server.channels).toHaveLength(1)
    expect(server.requests.filter((request) => request instanceof PublishRequest)).toHaveLength(0)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })
  it('are continued with a growing delay if the server refuses every Publish request', async () => {
    server.onPublish = refuse(StatusCode.BadTooManyPublishRequests)
    await loseConnection()
    await vi.advanceTimersByTimeAsync(60_000)

    // At once, after 1, 2 and 4 s, and then every 8 s.
    expect(server.channels.length).toBeGreaterThan(8)
    expect(server.channels.length).toBeLessThan(15)
    expect(onRecoveryFailed).not.toHaveBeenCalled()
  })
})
