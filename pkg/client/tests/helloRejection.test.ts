/**
 * Behaviour of the client towards a server that answers Hello with an Error message
 * (OPC 10000-6 §7.1.2.5 and §7.1.5).
 */
import { BinaryWriter, ChannelClosedError, MsgError, NodeId, StatusCode } from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'

/** Reaction of the server to the Hello message. */
type Reaction = 'error' | 'close' | 'unreachable' | 'silent'

const rejection = {
  name: 'HelloRejectedError',
  statusCode: StatusCode.BadTcpEndpointUrlInvalid,
}
const nodeId = NodeId.newNumeric(0, 2258)

let reaction: Reaction
let sockets: FakeWebSocket[]

function encodeError(): ArrayBuffer {
  const writer = new BinaryWriter()
  new MsgError(StatusCode.BadTcpEndpointUrlInvalid, 'unknown URL').encode(writer)
  writer.writeUInt32At(writer.getLength(), 4)
  return Uint8Array.from(writer.getData()).buffer
}

class FakeWebSocket {
  static readonly OPEN = 1
  readyState = 0
  binaryType = ''
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null

  constructor() {
    sockets.push(this)
    queueMicrotask(() => {
      if (reaction === 'unreachable') {
        this.onerror?.()
        return
      }
      this.readyState = FakeWebSocket.OPEN
      this.onopen?.()
    })
  }

  send(): void {
    if (reaction === 'silent') return
    queueMicrotask(() => {
      if (reaction === 'error') this.onmessage?.({ data: encodeError() })
      this.onclose?.({ code: 1000 })
    })
  }

  close(): void {
    this.readyState = 3
  }
}

function createClient(): Client {
  const loggerFactory = { getLogger: () => new Proxy({}, { get: () => () => undefined }) }
  return new Client(
    'opc.wss://test/wrong',
    ConfigurationClient.getSimple('test', 'test', loggerFactory as never),
    UserIdentity.newAnonymous(),
  )
}

/** A client whose connection was lost, so that every request triggers a reconnect. */
function createClientWithLostConnection() {
  const client = createClient()
  const internals = client as unknown as Record<string, unknown> & { startKeepAlive(): void }
  internals.session = { getAuthToken: () => nodeId }
  const lose = vi.fn().mockRejectedValue(new ChannelClosedError('connection lost'))
  internals.attributeService = { ReadValue: lose }
  internals.browseService = { browse: lose }
  internals.startKeepAlive()
  return client
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeWebSocket)
  reaction = 'error'
  sockets = []
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('a server that rejects the Hello message', () => {
  it.each<[string, (client: Client) => Promise<unknown>]>([
    ['connect()', (client) => client.connect()],
    ['getEndpoints()', (client) => client.getEndpoints()],
  ])('makes %s fail after 10 attempts', async (_name, call) => {
    const result = expect(call(createClient())).rejects.toMatchObject(rejection)
    await vi.advanceTimersByTimeAsync(60_000)

    await result
    expect(sockets).toHaveLength(10)
    expect(sockets.every(({ readyState }) => readyState === 3)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('makes later requests fail at once, until connect() is called again', async () => {
    const client = createClient()
    const first = expect(client.connect()).rejects.toMatchObject(rejection)
    await vi.advanceTimersByTimeAsync(60_000)
    await first

    await expect(client.read([nodeId])).rejects.toMatchObject(rejection)
    expect(sockets).toHaveLength(10)

    await client.disconnect()
    const second = expect(client.connect()).rejects.toMatchObject(rejection)
    await vi.advanceTimersByTimeAsync(60_000)
    await second
    expect(sockets).toHaveLength(20)
  })

  it('makes all requests that wait for a reconnect fail', async () => {
    const client = createClientWithLostConnection()
    const onRecoveryFailed = vi.fn()
    client.onRecoveryFailed = onRecoveryFailed

    const pending = [client.read([nodeId]), client.browse(nodeId)].map((request) =>
      expect(request).rejects.toMatchObject(rejection),
    )
    await vi.advanceTimersByTimeAsync(60_000)

    await Promise.all(pending)
    expect(sockets).toHaveLength(10)
    // This includes the keep-alive timer, which would use the closed connection.
    expect(vi.getTimerCount()).toBe(0)
    expect(onRecoveryFailed).toHaveBeenCalledOnce()
    expect(onRecoveryFailed).toHaveBeenCalledWith({
      affected: 'connection',
      error: expect.objectContaining(rejection) as Error,
    })
    await client.disconnect()
  })

  it('is not contacted again after disconnect()', async () => {
    const client = createClient()
    const result = expect(client.connect()).rejects.toThrow('disconnected')
    await vi.advanceTimersByTimeAsync(3000)
    expect(sockets).toHaveLength(2)

    await client.disconnect()

    await result
    expect(vi.getTimerCount()).toBe(0)
    expect(sockets).toHaveLength(2)
  })
})

describe('a network failure', () => {
  it.each<[Reaction, string]>([
    ['unreachable', 'WebSocket error during connect'],
    ['close', 'closed the connection'],
  ])('makes connect() fail at once (%s)', async (failure, message) => {
    reaction = failure

    await expect(createClient().connect()).rejects.toThrow(message)

    expect(sockets).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not end the reconnects of later requests', async () => {
    reaction = 'unreachable'
    const client = createClientWithLostConnection()

    for (let request = 1; request <= 12; request++) {
      await expect(client.read([nodeId])).rejects.toThrow('connection lost')
      expect(sockets).toHaveLength(request)
    }
    await client.disconnect()
  })
})

it('a server that does not answer the Hello message is left by disconnect()', async () => {
  reaction = 'silent'
  const client = createClient()
  const result = expect(client.connect()).rejects.toThrow('disconnected')
  await vi.advanceTimersByTimeAsync(3000)

  await client.disconnect()

  await result
  expect(sockets.map(({ readyState }) => readyState)).toEqual([3])
  expect(vi.getTimerCount()).toBe(0)
})

it.each<[string, (client: Client) => Promise<unknown>]>([
  ['connect()', (client) => client.connect()],
  ['getEndpoints()', (client) => client.getEndpoints()],
])('a server that does not answer the Hello message makes %s fail', async (_name, call) => {
  reaction = 'silent'
  const result = expect(call(createClient())).rejects.toMatchObject({
    name: 'RequestTimeoutError',
    statusCode: StatusCode.BadRequestTimeout,
  })

  await vi.advanceTimersByTimeAsync(60_000)

  await result
  // It is no rejection, so the attempt is not repeated.
  expect(sockets.map(({ readyState }) => readyState)).toEqual([3])
  expect(vi.getTimerCount()).toBe(0)
})

it('an invalid request timeout makes connect() fail before anything is sent', async () => {
  const configuration = ConfigurationClient.getSimple('test', 'test')
  configuration.requestTimeoutMs = -1
  const client = new Client('opc.wss://test', configuration, UserIdentity.newAnonymous())

  await expect(client.connect()).rejects.toThrow(RangeError)

  expect(sockets).toEqual([])
})
