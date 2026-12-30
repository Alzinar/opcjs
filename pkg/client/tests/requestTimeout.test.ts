/**
 * The client does not wait forever for a server that does not answer (OPC 10000-4 §7.32), and it
 * notices when the connection is dead (OPC 10000-4 §5.14.1.1 and §6.7).
 */
import {
  ActivateSessionResponse,
  ChannelClosedError,
  type IOpcType,
  NodeId,
  NotificationMessage,
  PublishRequest,
  PublishResponse,
  ReadRequest,
  type RequestHeader,
  ServerStateEnum,
  ServiceError,
  StatusCode,
  UserTokenTypeEnum,
  WriteRequest,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'
import {
  createSilentLoggerFactory,
  ENDPOINT_URL,
  FakeServer,
  SUBSCRIPTION_ID,
  withHeader,
} from './fakeServer.js'

const REQUEST_TIMEOUT_MS = 5_000
const KEEP_ALIVE_INTERVAL_MS = 20_000
const timeoutError = { name: 'RequestTimeoutError', statusCode: StatusCode.BadRequestTimeout }
const nodeId = NodeId.newNumeric(0, 2258)
const neverAnswer = () => new Promise<never>(() => undefined)

let server: FakeServer
let client: Client
let configuration: ConfigurationClient

function getTimeoutHint(request: IOpcType): number {
  return (request as unknown as { requestHeader: RequestHeader }).requestHeader.timeoutHint
}

function countReads(): number {
  return server.requests.filter((request) => request instanceof ReadRequest).length
}

beforeEach(() => {
  vi.useFakeTimers()
  server = new FakeServer()
  server.requestTimeoutMs = REQUEST_TIMEOUT_MS
  configuration = ConfigurationClient.getSimple('test', 'test', createSilentLoggerFactory())
  configuration.requestTimeoutMs = REQUEST_TIMEOUT_MS
  configuration.keepAliveIntervalMs = KEEP_ALIVE_INTERVAL_MS
  client = new Client(ENDPOINT_URL, configuration, UserIdentity.newAnonymous())
  Object.assign(client, {
    openSessionChannel: async () => server.openConnection(),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
})

afterEach(() => {
  vi.useRealTimers()
})

it('has a default of one minute', () => {
  expect(ConfigurationClient.getSimple('test', 'test').requestTimeoutMs).toBe(60_000)
})

it('sends the timeout with every request except Publish', async () => {
  await client.connect()
  await client.write(nodeId, 'value')
  await client.subscribe([nodeId], () => undefined)
  await client.disconnect()

  const hints = server.requests.map((request) => [request.constructor.name, getTimeoutHint(request)])
  expect(hints.length).toBeGreaterThan(7)
  for (const [name, hint] of hints) {
    expect([name, hint]).toEqual([name, name === PublishRequest.name ? 0 : REQUEST_TIMEOUT_MS])
  }
})

describe('a request without an answer', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['read()', () => client.read([nodeId])],
    ['write()', () => client.write(nodeId, 'value')],
  ])('makes %s fail, but is not repeated', async (_name, request) => {
    await client.connect()
    await vi.advanceTimersByTimeAsync(0)
    server.onRead = neverAnswer
    server.onWrite = neverAnswer
    const sentBefore = server.requests.length

    const result = expect(request()).rejects.toMatchObject(timeoutError)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)

    await result
    expect(server.requests).toHaveLength(sentBefore + 1)
    expect(server.channels).toHaveLength(1)
  })

  it.each<[string, () => void]>([
    ['CreateSession', () => (server.onCreate = neverAnswer)],
    ['ActivateSession', () => (server.onActivate = neverAnswer)],
  ])('makes connect() fail if it is %s', async (_name, prepare) => {
    prepare()

    const result = expect(client.connect()).rejects.toMatchObject(timeoutError)
    // Closing the session that was not activated may take a little longer.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 5_000)

    await result
    expect(server.openChannels).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('a reconnect does not create a second session if the server does not answer', async () => {
  await client.connect()
  server.onActivate = neverAnswer
  const internals = client as unknown as { handlePublishLoopError(): void }

  await vi.advanceTimersByTimeAsync(configuration.minReconnectDelayMs)
  internals.handlePublishLoopError()
  await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
  expect(server.openSessions.size).toBe(1)
  expect(server.openChannels).toEqual([])

  server.onActivate = async () => withHeader(new ActivateSessionResponse())
  await client.read([nodeId])
  expect(server.openSessions.size).toBe(1)
})

describe('the keep-alive', () => {
  it('reconnects if the server does not answer it', async () => {
    await client.connect()
    await vi.advanceTimersByTimeAsync(0)
    server.onRead = neverAnswer
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS + REQUEST_TIMEOUT_MS)

    expect(server.channels).toHaveLength(2)
    expect(server.openChannels).toEqual([server.channels[1]])
    expect(server.openSessions.size).toBe(1)
  })

  it('does not reconnect after disconnect()', async () => {
    await client.connect()
    await vi.advanceTimersByTimeAsync(0)
    server.onRead = neverAnswer
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)

    await client.disconnect({ force: true })
    await vi.advanceTimersByTimeAsync(100_000)

    expect(server.channels).toHaveLength(1)
  })

  it('makes other requests fail or repeats them, depending on what they do', async () => {
    await client.connect()
    await vi.advanceTimersByTimeAsync(0)
    server.onRead = neverAnswer
    server.onWrite = neverAnswer
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)
    // Sent later than the keep-alive, so they are still pending when the client reconnects.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS / 2)
    const write = client.write(nodeId, 'value').catch((error: Error) => error.name)
    const read = client.read([nodeId])
    setTimeout(() => (server.onRead = new FakeServer().onRead), REQUEST_TIMEOUT_MS / 2 - 1)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS / 2)

    // The server may have executed the write.
    expect(await write).toBe('RequestAbandonedError')
    expect(await read).toEqual([])
    expect(server.requests.filter((request) => request instanceof WriteRequest)).toHaveLength(1)
  })

  it('repeats a request only once if the connection was lost', async () => {
    await client.connect()
    await vi.advanceTimersByTimeAsync(0)
    const lost = new ChannelClosedError('The connection was lost', { cause: new Error('reset') })
    server.onRead = () => Promise.reject(lost)
    const readsBefore = countReads()

    await expect(client.read([nodeId])).rejects.toBe(lost)

    // One of them reads the NamespaceArray after the reconnect.
    expect(countReads() - readsBefore).toBe(3)
  })

  it.each([
    ['more often', 1, true],
    ['less often', 1_000, false],
  ])('relies on a subscription that reports %s', async (_name, keepAliveCount, isSufficient) => {
    server.onPublish = answerAfter(1_000)
    await client.connect()
    await client.subscribe([nodeId], () => undefined, {
      requestedPublishingInterval: 1_000,
      requestedMaxKeepAliveCount: keepAliveCount,
    })
    server.requests.length = 0

    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)

    const reads = server.requests.filter((request) => request instanceof ReadRequest)
    expect(reads).toHaveLength(isSufficient ? 0 : 1)
    expect(server.channels).toHaveLength(1)
  })
})

function answerAfter(delayMs: number) {
  return () =>
    new Promise<PublishResponse>((resolve) => {
      setTimeout(() => {
        const response = withHeader(new PublishResponse())
        response.subscriptionId = SUBSCRIPTION_ID
        resolve(response)
      }, delayMs)
    })
}

describe('a subscription', () => {
  /** Time after which the server has to report something, and the time it may take. */
  const LIMIT_MS = 1_000 * 10 + REQUEST_TIMEOUT_MS
  const options = { requestedPublishingInterval: 1_000, requestedMaxKeepAliveCount: 10 }

  beforeEach(async () => {
    configuration.keepAliveIntervalMs = 1_000_000
    await client.connect()
  })

  it('survives waiting longer than the request timeout for a notification', async () => {
    server.onPublish = answerAfter(REQUEST_TIMEOUT_MS * 2)
    await client.subscribe([nodeId], () => undefined, options)

    await vi.advanceTimersByTimeAsync(LIMIT_MS * 10)

    expect(server.channels).toHaveLength(1)
  })

  it('makes the client reconnect if the server reports nothing any more', async () => {
    await client.subscribe([nodeId], () => undefined, options)

    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(server.channels).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)

    expect(server.channels).toHaveLength(2)
    expect(server.openSessions.size).toBe(1)
  })

  it('is only watched as long as it exists', async () => {
    const { delete: deleteSubscription } = await client.subscribe([nodeId], () => undefined, options)
    const timers = vi.getTimerCount()

    void deleteSubscription().catch(() => undefined)

    // Only the timeout of the request is new.
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers)
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1)
    expect(server.channels).toHaveLength(1)
  })

  it('is not watched without a request timeout', async () => {
    await client.disconnect()
    configuration.requestTimeoutMs = 0
    await client.connect()
    await client.subscribe([nodeId], () => undefined, options)

    await vi.advanceTimersByTimeAsync(LIMIT_MS * 10)

    expect(server.channels).toHaveLength(2)
  })
})

describe('a connection that is lost', () => {
  let isNetworkDown: boolean

  beforeEach(async () => {
    isNetworkDown = false
    Object.assign(client, {
      openSessionChannel: async () => {
        if (isNetworkDown) throw new ChannelClosedError('unreachable')
        return server.openConnection()
      },
    })
    await client.connect()
    await vi.advanceTimersByTimeAsync(0)
  })

  /** The server does not answer any more, and cannot be reached either. */
  async function loseConnection(): Promise<void> {
    const { onRead } = server
    server.onRead = neverAnswer
    isNetworkDown = true
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS + REQUEST_TIMEOUT_MS)
    server.onRead = onRead
    expect(server.openChannels).toEqual([])
  }

  it('is replaced as soon as the network is back', async () => {
    await loseConnection()
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS * 3)
    expect(server.openChannels).toEqual([])

    isNetworkDown = false
    await vi.advanceTimersByTimeAsync(configuration.maxReconnectDelayMs)

    expect(server.openChannels).toHaveLength(1)
    expect(server.openSessions.size).toBe(1)
  })

  it('is monitored again after a request replaced it', async () => {
    await loseConnection()
    isNetworkDown = false
    await client.read([nodeId])
    const readsBefore = countReads()

    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS * 3)

    expect(countReads() - readsBefore).toBeGreaterThanOrEqual(3)
    expect(server.openChannels).toHaveLength(1)
  })

  it('publishes again after a request replaced it', async () => {
    await client.subscribe([nodeId], () => undefined)
    await loseConnection()
    isNetworkDown = false
    server.requests.length = 0

    await client.read([nodeId])
    await vi.advanceTimersByTimeAsync(0)

    expect(server.requests.some((request) => request instanceof PublishRequest)).toBe(true)
  })

  it('is monitored again after a shutdown of the server', async () => {
    const internals = client as unknown as { handleServerShutdownDetected(): void }
    isNetworkDown = true
    internals.handleServerShutdownDetected()
    await vi.advanceTimersByTimeAsync(configuration.shutdownReconnectDelayMs + 1_000)
    expect(server.openChannels).toEqual([])

    isNetworkDown = false
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)

    expect(server.openChannels).toHaveLength(1)
  })

  it.each([
    ['the session', () => server.openSessions.clear()],
    ['the subscription', () => server.expireSubscriptions()],
  ])('does not make the client reconnect forever if %s has expired', async (_name, expire) => {
    await client.subscribe([nodeId], () => undefined, {
      requestedPublishingInterval: 1_000,
      requestedMaxKeepAliveCount: 10,
    })
    expire()
    // A subscription that was created again gets its keep-alive messages. Otherwise, the connection
    // would be considered dead again and again.
    server.onPublish = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000))
      const notificationMessage = Object.assign(new NotificationMessage(), { sequenceNumber: 1, notificationData: [] })
      return Object.assign(withHeader(new PublishResponse()), { subscriptionId: SUBSCRIPTION_ID, notificationMessage })
    }
    // Lets time pass while connecting, so that an endless loop does not block the test.
    const { onCreate } = server
    server.onCreate = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      await onCreate()
    }
    server.onActivate = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return withHeader(new ActivateSessionResponse())
    }

    await vi.advanceTimersByTimeAsync(60_000)

    expect(server.channels.length).toBeLessThanOrEqual(2)
    expect(server.openChannels).toHaveLength(1)
    // Another subscription works.
    server.requests.length = 0
    await client.subscribe([nodeId], () => undefined)
    // The previous Publish request may still wait for its answer.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(server.requests.some((request) => request instanceof PublishRequest)).toBe(true)
  })

  describe('for good, because the server refuses the client', () => {
    const KEEP_ALIVES_MS = KEEP_ALIVE_INTERVAL_MS * 10
    let attemptCount: number
    let isRefused: boolean

    /** The connection is lost, and the only attempt to replace it fails. */
    async function loseForGood(): Promise<void> {
      isRefused = true
      client.onRecoveryFailed = vi.fn()
      server.onRead = () => Promise.reject(new ChannelClosedError('connection lost'))
      server.openChannels.at(-1)?.close()
      failPublish(new ChannelClosedError('connection lost'))
      // Longer than the delay before the attempt.
      await vi.advanceTimersByTimeAsync(2_000)
      expect(client.onRecoveryFailed).toHaveBeenCalledOnce()
      expect(attemptCount).toBe(1)
    }

    let failPublish: (error: Error) => void

    beforeEach(async () => {
      server.onPublish = () =>
        new Promise((_resolve, reject) => {
          failPublish = reject
        })
      await client.subscribe([nodeId], () => undefined)
      attemptCount = 0
      Object.assign(client, {
        openSessionChannel: async () => {
          attemptCount++
          if (isRefused) throw new Error('refused')
          if (isNetworkDown) throw new ChannelClosedError('unreachable')
          return server.openConnection()
        },
      })
    })

    it('is not replaced again', async () => {
      await loseForGood()

      await vi.advanceTimersByTimeAsync(KEEP_ALIVES_MS)

      expect(attemptCount).toBe(1)
      await client.disconnect({ force: true })
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each<[string, () => Promise<unknown>]>([
      ['a request', () => client.read([nodeId])],
      ['connect()', () => client.connect()],
    ])('is monitored again if %s finds the server after all', async (_name, recover) => {
      await loseForGood()
      isRefused = false
      server.onRead = new FakeServer().onRead
      await recover()

      server.requests.length = 0
      await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)
      expect(countReads()).toBeGreaterThan(0)

      await loseConnection()
      attemptCount = 0
      await vi.advanceTimersByTimeAsync(KEEP_ALIVES_MS)
      expect(attemptCount).toBeGreaterThan(1)
    })
  })

  it.each<[string, () => void]>([
    [
      'the server refuses the login',
      () => {
        server.onActivate = () =>
          Promise.reject(new ServiceError('refused', StatusCode.BadIdentityTokenRejected))
      },
    ],
    [
      'the user cancels the login',
      () => {
        server.sessionEndpoint.userIdentityTokens![0].tokenType = UserTokenTypeEnum.IssuedToken
        server.sessionEndpoint.userIdentityTokens![0].issuerEndpointUrl = '{}'
        const identity = UserIdentity.newWithIssuerToken(() => Promise.reject(new Error('cancelled')))
        Object.assign(client, { identity })
      },
    ],
  ])('is not replaced again and again if %s', async (_name, refuse) => {
    refuse()
    server.onRead = neverAnswer
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS + REQUEST_TIMEOUT_MS)
    const channelCount = server.channels.length
    expect(channelCount).toBe(2)

    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS * 10)

    expect(server.channels).toHaveLength(channelCount)
  })

  it('is replaced again if the server is still shutting down', async () => {
    const halted = JSON.stringify({ serviceResult: StatusCode.BadServerHalted })
    server.onActivate = () =>
      Promise.reject(new ServiceError(`ServiceFault: ${halted}`, StatusCode.BadServerHalted))
    server.onRead = neverAnswer
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS + REQUEST_TIMEOUT_MS)
    server.onActivate = async () => withHeader(new ActivateSessionResponse())
    server.onRead = new FakeServer().onRead

    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)

    expect(server.openChannels).toHaveLength(1)
  })

  it('keeps its session if the connection is lost once more while it is activated', async () => {
    const [session] = server.openSessions
    server.onActivate = async () => {
      server.openChannels.at(-1)?.close()
      return neverAnswer()
    }
    server.onRead = neverAnswer
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS + REQUEST_TIMEOUT_MS)
    server.onActivate = async () => withHeader(new ActivateSessionResponse())
    server.onRead = new FakeServer().onRead

    await client.read([nodeId])

    expect([...server.openSessions]).toEqual([session])
    expect(client.getSession().getAuthToken().toString()).toBe(session)
  })

  it('does not make a keep-alive that is answered late affect the next connection', async () => {
    const onServerShutdown = vi.fn()
    client.onServerShutdown = onServerShutdown
    // Reported although the channel is closed, e.g. because the answer was already on its way.
    let answer: (results: unknown) => void = () => undefined
    const internals = client as unknown as { attributeService: { ReadValue: () => Promise<unknown> } }
    internals.attributeService.ReadValue = () => new Promise((resolve) => (answer = resolve))
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS)

    await client.connect()
    answer([{ value: { value: { data: { state: ServerStateEnum.Shutdown } } } }])
    await vi.advanceTimersByTimeAsync(0)

    expect(onServerShutdown).not.toHaveBeenCalled()
  })
})
