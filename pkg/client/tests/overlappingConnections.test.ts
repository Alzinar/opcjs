/**
 * disconnect() and connect() take effect whatever the client is doing: nothing that was started
 * before may leave a Session, a channel or a timer behind, or change the new connection.
 */
import {
  ActivateSessionResponse,
  CloseSessionResponse,
  NodeId,
  ServiceError,
  StatusCode,
  UserTokenTypeEnum,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { SessionInvalidError } from '../src/sessions/sessionInvalidError.js'
import { UserIdentity } from '../src/userIdentity.js'
import { ENDPOINT_URL, FakeServer, withHeader } from './fakeServer.js'

/** Private members used by these tests. */
type ClientInternals = {
  handlePublishLoopError: () => void
  handleServerShutdownDetected: () => void
  computeReconnectDelayMs: () => Promise<number>
  attributeService: { ReadValue: () => Promise<unknown> }
}

const ANSWER_TIME_MS = 100
const nodeId = NodeId.newNumeric(0, 2258)
const firstSession = NodeId.newNumeric(0, 101).toString()
const secondSession = NodeId.newNumeric(0, 102).toString()

let server: FakeServer
let client: Client
let internals: ClientInternals

const neverAnswer = () => new Promise<never>(() => undefined)
const answerLate = () => new Promise<void>((resolve) => setTimeout(resolve, ANSWER_TIME_MS))

/** Runs `operation` to its end while the time passes. */
async function complete<T>(operation: Promise<T>): Promise<T> {
  const result = operation.then(
    (value) => () => value,
    (error: unknown) => () => {
      throw error
    },
  )
  await vi.advanceTimersByTimeAsync(30_000)
  return (await result)()
}

function expectNothingLeft(): void {
  expect([...server.openSessions]).toEqual([])
  expect(server.openChannels).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
}

/** The client works with the only Session and the only channel that are open. */
function expectOnlyConnection(session: string): void {
  expect([...server.openSessions]).toEqual([session])
  expect(client.getSession().getAuthToken().toString()).toBe(session)
  expect(server.openChannels).toHaveLength(1)
  expect((client as unknown as { secureChannel: unknown }).secureChannel).toBe(server.openChannels[0])
}

beforeEach(async () => {
  vi.useFakeTimers()
  const loggerFactory = { getLogger: () => new Proxy({}, { get: () => () => undefined }) }
  const configuration = ConfigurationClient.getSimple('test', 'test', loggerFactory as never)
  configuration.keepAliveIntervalMs = 1_000_000
  server = new FakeServer()
  client = new Client(ENDPOINT_URL, configuration, UserIdentity.newAnonymous())
  internals = Object.assign(client as unknown as ClientInternals, {
    openSessionChannel: async () => ({ sc: server.openChannel(), ws: { close: vi.fn() } }),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
})

afterEach(() => {
  vi.useRealTimers()
})

/** Situations in which a Session is being created or activated. Each starts from a connection. */
const situations: [string, () => void][] = [
  [
    'a reconnect activates the session',
    () => {
      server.onActivate = () => answerLate().then(() => withHeader(new ActivateSessionResponse()))
      internals.handlePublishLoopError()
    },
  ],
  [
    'a reconnect activates the session, but the server rejects it',
    () => {
      server.onActivate = async () => {
        await answerLate()
        throw new ServiceError('rejected', StatusCode.BadIdentityTokenRejected)
      }
      internals.handlePublishLoopError()
      // The client cannot close a Session it could not activate, so the server has to end it.
      setTimeout(() => server.openSessions.delete(firstSession), ANSWER_TIME_MS)
    },
  ],
  [
    'a reconnect creates a new session',
    () => {
      server.openSessions.clear()
      server.onCreate = answerLate
      internals.handlePublishLoopError()
    },
  ],
  [
    'a new session replaces an expired one',
    () => {
      server.openSessions.clear()
      server.onCreate = answerLate
      internals.attributeService.ReadValue = () =>
        Promise.reject(new SessionInvalidError(StatusCode.BadSessionIdInvalid))
      client.read([nodeId]).catch(() => undefined)
    },
  ],
]

describe.each(situations)('while %s', (_name, start) => {
  beforeEach(async () => {
    await client.connect()
    expectOnlyConnection(firstSession)
    start()
    await vi.advanceTimersByTimeAsync(ANSWER_TIME_MS / 2)
  })

  it('disconnect() leaves nothing behind', async () => {
    await complete(client.disconnect())

    expectNothingLeft()
  })

  it('connect() only keeps its own session', async () => {
    const connecting = client.connect()
    server.onActivate = async () => withHeader(new ActivateSessionResponse())
    await complete(connecting)

    const [session] = server.openSessions
    expectOnlyConnection(session)
  })
})

describe('while connect() waits for the login', () => {
  let first: Promise<unknown>

  beforeEach(async () => {
    server.onActivate = () => answerLate().then(() => withHeader(new ActivateSessionResponse()))
    first = client.connect().catch((error: Error) => error.message)
    await vi.advanceTimersByTimeAsync(ANSWER_TIME_MS / 2)
    expect(server.openSessions.size).toBe(1)
  })

  it('disconnect() leaves nothing behind', async () => {
    await complete(client.disconnect())

    expect(await first).toContain('disconnected')
    expectNothingLeft()
  })

  it.each([
    ['connect()', async () => undefined],
    ['disconnect() and connect()', () => client.disconnect()],
  ])('%s only keeps the session of the last call', async (_name, disconnect) => {
    void disconnect()
    await complete(client.connect())

    expect(await first).toMatch(/disconnected|called again/)
    expectOnlyConnection(secondSession)
  })
})

/** Situations in which the client waits for an answer that never comes. */
const silentSituations: [string, () => Promise<unknown>][] = [
  [
    'CreateSession of connect()',
    async () => {
      server.onCreate = neverAnswer
      return client.connect()
    },
  ],
  [
    'the login of connect()',
    async () => {
      server.onActivate = neverAnswer
      return client.connect()
    },
  ],
  [
    'the login of a reconnect',
    async () => {
      await client.connect()
      server.onActivate = neverAnswer
      internals.handlePublishLoopError()
    },
  ],
  [
    'CreateSession of a new session that replaces an expired one',
    async () => {
      await client.connect()
      server.openSessions.clear()
      server.onCreate = neverAnswer
      internals.attributeService.ReadValue = () =>
        Promise.reject(new SessionInvalidError(StatusCode.BadSessionIdInvalid))
      return client.read([nodeId])
    },
  ],
]

describe.each(silentSituations)('while the server does not answer %s', (_name, start) => {
  let pending: Promise<unknown>

  beforeEach(async () => {
    pending = start().catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(ANSWER_TIME_MS)
    expect(server.openChannels).toHaveLength(1)
  })

  it('disconnect() ends everything', async () => {
    await complete(client.disconnect())

    await pending
    expect(server.openChannels).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('connect() replaces the connection', async () => {
    const connecting = client.connect()
    const [silentChannel] = server.openChannels
    server.onCreate = async () => undefined
    server.onActivate = async () => withHeader(new ActivateSessionResponse())
    await complete(connecting)

    await pending
    expect(silentChannel.isClosed).toBe(true)
    expect(server.openChannels).toHaveLength(1)
  })
})

it('disconnect() closes the session of a login that the user does not complete', async () => {
  server.sessionEndpoint.userIdentityTokens![0].tokenType = UserTokenTypeEnum.IssuedToken
  server.sessionEndpoint.userIdentityTokens![0].issuerEndpointUrl = '{}'
  Object.assign(client, { identity: UserIdentity.newWithIssuerToken(neverAnswer) })
  const connecting = client.connect().catch((error: Error) => error.message)
  await vi.advanceTimersByTimeAsync(0)
  expect(server.openSessions.size).toBe(1)

  await complete(client.disconnect())

  expect(await connecting).toContain('disconnected')
  expectNothingLeft()
})

describe('a request during connect()', () => {
  const connects = [
    ['the first', async () => undefined],
    ['a later', async () => {
      await client.connect()
      await client.disconnect()
    }],
  ] as const

  it.each(connects)('uses the connection of %s connect()', async (_name, prepare) => {
    await prepare()
    Object.assign(client, {
      openSessionChannel: async () => {
        await answerLate()
        return { sc: server.openChannel(), ws: { close: vi.fn() } }
      },
    })
    let isConnected = false
    const connecting = client.connect().then(() => {
      isConnected = true
    })
    const wasConnected = client.read([nodeId]).then(() => isConnected)

    await complete(connecting)

    expect(await wasConnected).toBe(true)
    expect(server.openSessions.size).toBe(1)
    expectOnlyConnection([...server.openSessions][0])
  })

  it('fails if connect() fails', async () => {
    server.onActivate = () =>
      Promise.reject(new ServiceError('rejected', StatusCode.BadIdentityTokenRejected))
    const connecting = client.connect()
    const read = client.read([nodeId])

    const results = await complete(Promise.allSettled([connecting, read]))

    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(server.channels).toHaveLength(1)
    expectNothingLeft()
  })

  it('fails at once if disconnect() is called', async () => {
    server.onCreate = answerLate
    const connecting = client.connect().catch(() => undefined)
    const disconnecting = client.disconnect()

    await expect(client.read([nodeId])).rejects.toThrow('disconnected')

    await complete(Promise.all([connecting, disconnecting]))
    expectNothingLeft()
  })
})

it('a second disconnect() waits until the first one has closed the session', async () => {
  await client.connect()
  server.onClose = async () => {
    await answerLate()
    server.openSessions.clear()
    return withHeader(new CloseSessionResponse())
  }

  void client.disconnect()
  const openSessions = client.disconnect().then(() => server.openSessions.size)

  expect(await complete(openSessions)).toBe(0)
  expectNothingLeft()
})

it('connect() replaces an existing connection', async () => {
  await client.connect()

  await complete(client.connect())

  expectOnlyConnection(secondSession)
})

it('connect() cancels a reconnect that is scheduled for later', async () => {
  await client.connect()
  internals.computeReconnectDelayMs = async () => 1000
  internals.handleServerShutdownDetected()
  await vi.advanceTimersByTimeAsync(0)

  await complete(client.connect())

  expectOnlyConnection(secondSession)
  expect(server.channels).toHaveLength(2)
})

it('disconnect() does not replace the session of requests that fail because of it', async () => {
  await client.connect()
  let failRead: (error: Error) => void = () => undefined
  internals.attributeService.ReadValue = () =>
    new Promise((_resolve, reject) => {
      failRead = reject
    })
  const closedByClient = new SessionInvalidError(StatusCode.BadSessionClosed)
  const read = expect(client.read([nodeId])).rejects.toBe(closedByClient)

  const disconnecting = client.disconnect()
  failRead(closedByClient)

  await read
  await complete(disconnecting)
  expectNothingLeft()
})
