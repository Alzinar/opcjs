/** Closing a WebSocket, in particular one whose peer does not answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { WebSocketReadableStream } from '../../src/transports/ws/WebSocketReadableStream'
import { WebSocketFascade } from '../../src/transports/ws/webSocketFascade'

class FakeWebSocket {
  static readonly OPEN = 1
  readyState = 0
  onopen: (() => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onmessage: unknown = null
  close = vi.fn()
  terminate?: () => void

  constructor() {
    sockets.push(this)
  }
}

let sockets: FakeWebSocket[]
let facade: WebSocketFascade

beforeEach(() => {
  sockets = []
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeWebSocket)
  facade = new WebSocketFascade({ endpoint: 'opc.wss://localhost:4840' })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('while the connection is being opened', () => {
  it.each(['close', 'terminate'] as const)('%s() ends connect() at once', async (method) => {
    const connecting = expect(facade.connect()).rejects.toThrow('closed by the client')

    facade[method]()

    await connecting
    expect(sockets[0].close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    // `ws` reports that the connection was not established; without a handler, the process would end.
    expect(sockets[0].onerror).toBeTypeOf('function')
  })

  it('a timeout closes the socket', async () => {
    const connecting = expect(facade.connect()).rejects.toThrow('timeout')

    await vi.advanceTimersByTimeAsync(10_000)

    await connecting
    expect(sockets[0].close).toHaveBeenCalledOnce()
  })
})

describe('terminate()', () => {
  beforeEach(async () => {
    const connecting = facade.connect()
    sockets[0].onopen?.()
    await connecting
  })

  it('skips the closing handshake if the WebSocket supports it', () => {
    sockets[0].terminate = vi.fn()

    facade.terminate()

    expect(sockets[0].terminate).toHaveBeenCalledOnce()
    expect(sockets[0].close).not.toHaveBeenCalled()
  })

  it('starts the closing handshake otherwise', () => {
    facade.terminate()

    expect(sockets[0].close).toHaveBeenCalledOnce()
    expect([sockets[0].onopen, sockets[0].onclose, sockets[0].onmessage]).toEqual([null, null, null])
  })
})

/** The standard WebSocket reports a failed connection with an error event, followed by a close event. */
describe('when the connection fails', () => {
  type SocketEvents = { onmessage: ((event: { data: ArrayBuffer }) => void) | null }

  let reader: ReadableStreamDefaultReader<Uint8Array>
  let socket: FakeWebSocket

  function failSocket(errorEvent: unknown): void {
    socket.onerror?.(errorEvent)
    socket.onclose?.({ code: 1006 })
  }

  beforeEach(async () => {
    reader = new WebSocketReadableStream(facade, 10).getReader()
    const connecting = facade.connect()
    socket = sockets[0]
    socket.onopen?.()
    await connecting
  })

  it.each([
    ['Node.js', { type: 'error', message: 'read ECONNRESET', error: new TypeError('terminated') }, 'WebSocket error: read ECONNRESET'],
    ['Node.js without a message', { type: 'error', message: '', error: new TypeError('terminated') }, 'WebSocket error: terminated'],
    // Browsers do not tell scripts any details.
    ['browsers', { type: 'error' }, 'WebSocket error'],
  ])('reports the event of %s as a readable error', async (_name, event, message) => {
    const reading = reader.read()

    failSocket(event)

    const error: unknown = await reading.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(message)
    expect((error as Error).cause).toBe((event as { error?: Error }).error)
  })

  it('still delivers the messages that were received before, e.g. the reason of the server', async () => {
    const { onmessage } = socket as unknown as SocketEvents
    onmessage?.({ data: Uint8Array.of(1).buffer })
    onmessage?.({ data: Uint8Array.of(2).buffer })
    onmessage?.({ data: Uint8Array.of(3).buffer })
    failSocket({ type: 'error' })

    expect((await reader.read()).value).toEqual(Uint8Array.of(1))
    expect((await reader.read()).value).toEqual(Uint8Array.of(2))
    expect((await reader.read()).value).toEqual(Uint8Array.of(3))
    await expect(reader.read()).rejects.toThrow('WebSocket error')
  })
})
