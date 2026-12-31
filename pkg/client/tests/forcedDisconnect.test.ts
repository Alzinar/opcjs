/**
 * disconnect({ force: true }) releases everything at once, whatever the client is doing. No test
 * lets time pass before it checks that, so none of them would notice a wait for the server.
 */
import {
  ActivateSessionResponse,
  CloseSessionRequest,
  NodeId,
  StatusCode,
  UserTokenTypeEnum,
} from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import type { ConnectionAttempts } from '../src/connectionAttempts.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { SessionInvalidError } from '../src/sessions/sessionInvalidError.js'
import { UserIdentity } from '../src/userIdentity.js'
import { createSilentLoggerFactory, ENDPOINT_URL, FakeServer, withHeader } from './fakeServer.js'

/** Private members used by these tests. */
type ClientInternals = {
  session?: unknown
  connecting?: unknown
  handlePublishLoopError: () => void
  handleServerShutdownDetected: () => void
  computeReconnectDelayMs: () => Promise<number>
  openSessionChannel: (attempts: ConnectionAttempts) => Promise<unknown>
  resolveCertificateStore: () => Promise<unknown>
}

const nodeId = NodeId.newNumeric(0, 2258)
const neverAnswer = () => new Promise<never>(() => undefined)

let server: FakeServer
let client: Client
let internals: ClientInternals
/** Results of all calls of the application, which must not hang. */
let calls: Promise<unknown>[]
let unhandledRejections: unknown[]

const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason)

function call(operation: Promise<unknown>): void {
  calls.push(operation.catch((error: Error) => error))
}

/** Lets everything run that does not wait for a timer or the server. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

function createClient(): Client {
  const configuration = ConfigurationClient.getSimple('test', 'test', createSilentLoggerFactory())
  return new Client(ENDPOINT_URL, configuration, UserIdentity.newAnonymous())
}

beforeEach(() => {
  vi.useFakeTimers()
  calls = []
  unhandledRejections = []
  process.on('unhandledRejection', onUnhandledRejection)
  server = new FakeServer()
  client = createClient()
  internals = Object.assign(client as unknown as ClientInternals, {
    openSessionChannel: async () => server.openConnection(),
    resolveCertificateStore: async () => ({ getOwn: async () => null }),
  })
})

afterEach(() => {
  vi.useRealTimers()
  process.off('unhandledRejection', onUnhandledRejection)
})

/** Members of the client that hold a secret, a connection or a callback of the application. */
const CONNECTION_DATA = [
  'session',
  'sessionHandler',
  'secureChannel',
  'secureChannelFacade',
  'transport',
  'attributeService',
  'methodService',
  'browseService',
  'subscriptionHandler',
]

function expectNothingLeft(): void {
  expect(server.openChannels).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
  const members = client as unknown as Record<string, unknown>
  expect(CONNECTION_DATA.filter((name) => members[name] !== undefined)).toEqual([])
}

const situations: [string, () => Promise<unknown> | void][] = [
  ['nothing is under way', () => client.connect()],
  [
    'requests are pending',
    async () => {
      await client.connect()
      server.onRead = neverAnswer
      server.onWrite = neverAnswer
      call(client.read([nodeId]))
      call(client.write(nodeId, 'value'))
      call(client.browse(nodeId))
      call(client.cancel(1))
    },
  ],
  [
    'a subscription is active',
    async () => {
      await client.connect()
      await client.subscribe([nodeId], () => undefined)
    },
  ],
  [
    'connect() creates a session',
    () => {
      server.onCreate = neverAnswer
      call(client.connect())
    },
  ],
  [
    'connect() logs in',
    () => {
      server.onActivate = neverAnswer
      call(client.connect())
    },
  ],
  [
    'the user logs in at an identity provider',
    () => {
      server.sessionEndpoint.userIdentityTokens![0].tokenType = UserTokenTypeEnum.IssuedToken
      server.sessionEndpoint.userIdentityTokens![0].issuerEndpointUrl = '{}'
      Object.assign(client, { identity: UserIdentity.newWithIssuerToken(neverAnswer) })
      call(client.connect())
    },
  ],
  [
    'the identity is changed',
    async () => {
      await client.connect()
      server.onActivate = neverAnswer
      call(client.impersonate(UserIdentity.newAnonymous()))
    },
  ],
  [
    'the certificate store is opened',
    () => {
      internals.resolveCertificateStore = neverAnswer
      call(client.connect())
    },
  ],
  [
    'the client reconnects',
    async () => {
      await client.connect()
      server.onActivate = neverAnswer
      internals.handlePublishLoopError()
      call(client.read([nodeId]))
    },
  ],
  [
    'the client replaces an expired session',
    async () => {
      await client.connect()
      server.onCreate = neverAnswer
      server.onRead = () => Promise.reject(new SessionInvalidError(StatusCode.BadSessionIdInvalid))
      call(client.read([nodeId]))
    },
  ],
  [
    'a reconnect is scheduled',
    async () => {
      await client.connect()
      internals.computeReconnectDelayMs = async () => 60_000
      internals.handleServerShutdownDetected()
    },
  ],
  [
    'disconnect() closes the session',
    async () => {
      await client.connect()
      server.onClose = neverAnswer
      call(client.disconnect())
    },
  ],
  [
    'disconnect() waits for the login of connect()',
    async () => {
      server.onActivate = neverAnswer
      call(client.connect())
      await settle()
      call(client.disconnect())
    },
  ],
  [
    'connect() closes the previous connection',
    async () => {
      await client.connect()
      server.onClose = neverAnswer
      call(client.connect())
    },
  ],
  [
    'the session of a login that was given up is closed',
    async () => {
      server.onActivate = neverAnswer
      server.onClose = neverAnswer
      call(client.connect())
      await settle()
      call(client.disconnect())
      // Longer than disconnect() waits for the login.
      await vi.advanceTimersByTimeAsync(5_100)
    },
  ],
  [
    'an earlier disconnect() closes the session, but later calls have ended',
    async () => {
      await client.connect()
      server.onClose = neverAnswer
      call(client.disconnect())
      await settle()
      call(client.disconnect())
      await settle()
      call(client.connect())
    },
  ],
  [
    'a session that could not be used is closed',
    () => {
      server.onActivate = () => Promise.reject(new Error('rejected'))
      server.onClose = neverAnswer
      call(client.connect())
    },
  ],
]

describe.each(situations)('while %s', (_name, start) => {
  beforeEach(async () => {
    await start()
    await settle()
  })

  it('releases everything without waiting', async () => {
    const closeRequests = server.requests.filter((r) => r instanceof CloseSessionRequest).length

    await client.disconnect({ force: true })
    await settle()

    expectNothingLeft()
    for (const socket of server.sockets) {
      expect(socket.terminate.mock.calls.length + socket.close.mock.calls.length).toBeGreaterThan(0)
    }
    await Promise.all(calls)
    expect(server.requests.filter((r) => r instanceof CloseSessionRequest)).toHaveLength(closeRequests)
    expect(unhandledRejections).toEqual([])
  })

  it('allows a new connect()', async () => {
    await client.disconnect({ force: true })
    Object.assign(server, new FakeServer(), { sessionEndpoint: server.sessionEndpoint })
    server.sessionEndpoint.userIdentityTokens![0].tokenType = UserTokenTypeEnum.Anonymous
    Object.assign(client, { identity: UserIdentity.newAnonymous() })
    internals.resolveCertificateStore = async () => ({ getOwn: async () => null })

    await client.connect()

    expect(await client.read([nodeId])).toEqual([])
    expect(server.openChannels).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(server.openChannels).toHaveLength(1)
  })
})

it('drops the connection synchronously', async () => {
  await client.connect()

  void client.disconnect({ force: true })

  expectNothingLeft()
  expect(server.sockets[0].terminate).toHaveBeenCalled()
})

it('does no harm if it is repeated or if there is no connection', async () => {
  await client.disconnect({ force: true })
  await client.connect()

  await Promise.all([client.disconnect({ force: true }), client.disconnect({ force: true })])
  await client.disconnect({ force: true })
  await client.disconnect()

  expectNothingLeft()
  expect(unhandledRejections).toEqual([])
})

describe.each<[string, () => Promise<unknown>]>([
  ['read()', () => client.read([nodeId])],
  ['write()', () => client.write(nodeId, 'value')],
  ['browse()', () => client.browse(nodeId)],
  ['callMethod()', () => client.callMethod(nodeId, nodeId)],
  ['getSelectionList()', () => client.getSelectionList(nodeId)],
  ['subscribe()', () => client.subscribe([nodeId], () => undefined)],
  ['subscribeEvent()', () => client.subscribeEvent([nodeId], () => undefined)],
  ['cancel()', () => client.cancel(1)],
  ['impersonate()', () => client.impersonate(UserIdentity.newAnonymous())],
])('%s fails at once', (_name, request) => {
  it('after a forced disconnect', async () => {
    await client.connect()
    await client.disconnect({ force: true })

    await expect(request()).rejects.toThrow(/disconnected|not connected/i)
    expectNothingLeft()
  })

  it('before connect()', async () => {
    await expect(request()).rejects.toThrow(/not connected/i)
    expect(server.channels).toEqual([])
  })

  it('after a connect() that failed', async () => {
    await client.connect()
    await client.disconnect()
    internals.openSessionChannel = () => Promise.reject(new Error('unreachable'))
    await expect(client.connect()).rejects.toThrow('unreachable')

    await expect(request()).rejects.toThrow(/not connected/i)
    expectNothingLeft()
  })
})

/**
 * Calls the client in random situations, with a server that answers late or never, and checks that
 * a forced disconnect always ends everything. The seed makes the sequences repeatable.
 */
it('ends everything after any sequence of calls', async () => {
  let seed = 7
  const random = (limit: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
    return (seed >> 8) % limit
  }
  // Not all operations of the fake server can be cancelled, so its timers are counted.
  let serverTimerCount = 0
  const sleep = (delayMs: number) => {
    serverTimerCount++
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        serverTimerCount--
        resolve()
      }, delayMs)
    })
  }
  const answerSometime = () => (random(6) === 0 ? neverAnswer() : sleep(random(40)))

  for (let round = 0; round < 1_000; round++) {
    server = new FakeServer()
    const { onRead } = server
    server.onCreate = answerSometime
    server.onActivate = async () => {
      await answerSometime()
      return withHeader(new ActivateSessionResponse())
    }
    server.onRead = async (request) => {
      await answerSometime()
      return onRead(request)
    }
    if (random(2) === 0) server.onClose = neverAnswer
    client = createClient()
    internals = Object.assign(client as unknown as ClientInternals, {
      openSessionChannel: async (attempts: ConnectionAttempts) => {
        await attempts.waitFor(sleep(random(20)))
        return server.openConnection()
      },
      resolveCertificateStore: async () => ({ getOwn: async () => null }),
    })
    const log: string[] = []
    const pending = new Set<string>()
    const run = (name: string, operation: () => Promise<unknown>) => {
      log.push(name)
      const id = `${log.length} ${name}`
      pending.add(id)
      operation().then(() => pending.delete(id), () => pending.delete(id))
    }
    const actions: Record<string, () => Promise<unknown>> = {
      connect: () => client.connect(),
      disconnect: () => client.disconnect(),
      read: () => client.read([nodeId]),
      write: () => client.write(nodeId, 'value'),
      subscribe: () => client.subscribe([nodeId], () => undefined),
      loseConnection: async () => {
        // Only a client that is connected monitors its connection.
        if (internals.session && !internals.connecting) internals.handlePublishLoopError()
      },
    }

    run('connect', actions.connect)
    for (let step = 0; step < 5; step++) {
      const delayMs = random(5) === 0 ? 5_000 : random(60)
      await vi.advanceTimersByTimeAsync(delayMs)
      log.push(`${delayMs} ms`)
      const name = Object.keys(actions)[random(6)]
      run(name, actions[name])
    }
    run('force', () => client.disconnect({ force: true }))
    await settle()

    const left = {
      channels: server.openChannels.length,
      timers: vi.getTimerCount() - serverTimerCount,
      pending: [...pending],
    }
    expect(left, `round ${round}: ${log.join(', ')}`).toEqual({ channels: 0, timers: 0, pending: [] })
    vi.clearAllTimers()
    serverTimerCount = 0
  }
  expect(unhandledRejections).toEqual([])
}, 60_000)

it('tells pending requests why they failed', async () => {
  await client.connect()
  server.onRead = neverAnswer
  const read = client.read([nodeId])
  const connectionLost = expect(read).rejects.toThrow('The client was disconnected.')

  void client.disconnect({ force: true })

  await connectionLost
})

it('does not store an identity whose activation it ended', async () => {
  await client.connect()
  const before = (client as unknown as { identity: UserIdentity }).identity
  server.onActivate = neverAnswer
  const impersonation = client.impersonate(UserIdentity.newAnonymous()).catch(() => undefined)

  await client.disconnect({ force: true })
  await impersonation
  server.onActivate = async () => withHeader(new ActivateSessionResponse())

  expect((client as unknown as { identity: UserIdentity }).identity).toBe(before)
})

describe('while the WebSocket', () => {
  class FakeWebSocket {
    static readonly OPEN = 1
    static opens = false
    static readonly sockets: FakeWebSocket[] = []
    readyState = 0
    onopen: (() => void) | null = null
    send = vi.fn()
    close = vi.fn()

    constructor() {
      FakeWebSocket.sockets.push(this)
      if (!FakeWebSocket.opens) return
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN
        this.onopen?.()
      })
    }
  }

  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.sockets.length = 0
    client = createClient()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe.each([
    ['is opening', false],
    ['waits for the answer to Hello', true],
  ])('%s', (_state, opens) => {
    it.each<[string, () => Promise<unknown>]>([
      ['connect()', () => client.connect()],
      ['getEndpoints()', () => client.getEndpoints()],
    ])('%s ends at once', async (_name, start) => {
      FakeWebSocket.opens = opens
      const result = expect(start()).rejects.toThrow('The client was disconnected.')
      await settle()
      expect(FakeWebSocket.sockets).toHaveLength(1)

      await client.disconnect({ force: true })

      await result
      expect(FakeWebSocket.sockets[0].close).toHaveBeenCalled()
      expectNothingLeft()
      expect(unhandledRejections).toEqual([])
    })
  })

  it('is opening, disconnect() without force ends connect() as well', async () => {
    FakeWebSocket.opens = false
    const result = expect(client.connect()).rejects.toThrow('The client was disconnected.')
    await settle()

    await client.disconnect()

    await result
    expect(FakeWebSocket.sockets[0].close).toHaveBeenCalled()
    expectNothingLeft()
  })
})
