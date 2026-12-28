import { type AddressInfo, createServer, type Server, Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChannelClosedError } from '../../src/secureChannel/pendingRequests'
import { createClientTransport } from '../../src/transports/clientTransport'
import { TcpTransport } from '../../src/transports/tcp/tcpTransport'

let server: Server
let port: number
let accepted: Promise<Socket>
const sockets: Socket[] = []

beforeEach(async () => {
  accepted = new Promise((resolve) => {
    // Half-open sockets show whether the transport ends its side on its own.
    server = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.push(socket)
      socket.on('error', () => undefined)
      resolve(socket)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const socket of sockets.splice(0)) socket.destroy()
  await new Promise((resolve) => server.close(resolve))
})

async function readAll(readable: ReadableStream<Uint8Array>): Promise<string> {
  let text = ''
  for await (const chunk of readable as unknown as AsyncIterable<Uint8Array>) text += Buffer.from(chunk).toString()
  return text
}

describe('createClientTransport', () => {
  it('connects over TCP for opc.tcp:// URLs, and transfers data in both directions', async () => {
    const { transport, connect } = createClientTransport(`opc.tcp://localhost:${port}/Server`)
    await connect()
    const peer = await accepted
    const received = new Promise((resolve) => peer.once('data', (data) => resolve(data.toString())))

    await transport.writable.getWriter().write(new TextEncoder().encode('ping'))
    expect(await received).toBe('ping')

    peer.end('pong')
    expect(await readAll(transport.readable)).toBe('pong')
  })

  it.each(['opc.wss', 'wss', 'opc.ws'])('uses a WebSocket for %s:// URLs', async (scheme) => {
    const urls: string[] = []
    vi.stubGlobal('WebSocket', class { constructor(url: string) { urls.push(url) } close() { /* nothing */ } })

    const { transport, connect } = createClientTransport(`${scheme}://localhost:${port}/Server`)
    const connecting = connect()
    transport.close()

    await expect(connecting).rejects.toBeInstanceOf(ChannelClosedError)
    expect(urls).toEqual([`wss://localhost:${port}/Server`])
  })

  it('says that browsers have no TCP', () => {
    vi.stubGlobal('process', undefined)
    expect(() => createClientTransport('opc.tcp://localhost')).toThrow(/Browsers can only connect to opc\.wss/)
  })

  it('fails if nobody listens', async () => {
    const free = createServer()
    await new Promise<void>((resolve) => free.listen(0, resolve))
    const { port: freePort } = free.address() as AddressInfo
    await new Promise((resolve) => free.close(resolve))

    await expect(createClientTransport(`opc.tcp://localhost:${freePort}`).connect()).rejects.toThrow(
      /^Cannot connect to localhost:\d+: .*ECONNREFUSED/,
    )
  })

  it('can be closed before and while it connects', async () => {
    const unused = createClientTransport(`opc.tcp://localhost:${port}`)
    unused.transport.close()
    await expect(unused.connect()).rejects.toBeInstanceOf(ChannelClosedError)

    const { transport, connect } = createClientTransport(`opc.tcp://localhost:${port}`)
    const connecting = connect()
    transport.close()
    await expect(connecting).rejects.toBeInstanceOf(ChannelClosedError)
  })
})

describe('TcpTransport', () => {
  async function connect(): Promise<{ transport: TcpTransport; socket: Socket; peer: Socket }> {
    const socket = new Socket()
    const transport = new TcpTransport(socket)
    await transport.connect('localhost', port)
    return { transport, socket, peer: await accepted }
  }

  it('sends everything before it closes the connection', async () => {
    const { transport, peer } = await connect()
    const received = readAll(peer as unknown as ReadableStream<Uint8Array>)
    const writer = transport.writable.getWriter()
    const size = 5_000_000

    void writer.write(new Uint8Array(size).fill(65))
    transport.send(new TextEncoder().encode('end'))
    await writer.close()

    const text = await received
    expect(text).toHaveLength(size + 3)
    expect(text.endsWith('Aend')).toBe(true)
  })

  it('makes a peer wait that sends faster than the data is processed', async () => {
    const { transport, socket, peer } = await connect()
    const size = 30_000_000
    peer.end(Buffer.alloc(size, 65))

    await vi.waitFor(() => expect(socket.isPaused()).toBe(true))
    expect(socket.bytesRead).toBeLessThan(size / 10)

    expect(await readAll(transport.readable)).toHaveLength(size)
  })

  it('waits for a peer that does not accept more data', async () => {
    const { transport, peer } = await connect()
    peer.pause()
    let isWritten = false
    const written = transport.writable.getWriter().write(new Uint8Array(30_000_000)).then(() => { isWritten = true })

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(isWritten).toBe(false)

    peer.resume()
    await written
  })

  it('delivers what was received before a connection loss, and then ends without an error', async () => {
    const { transport, peer } = await connect()
    peer.write('last words')
    await new Promise((resolve) => setTimeout(resolve, 50))
    peer.resetAndDestroy()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(await readAll(transport.readable)).toBe('last words')
    expect(() => transport.send(new Uint8Array(1))).toThrow(ChannelClosedError)
    await expect(transport.writable.getWriter().write(new Uint8Array(1))).rejects.toBeInstanceOf(ChannelClosedError)
  })

  it('cuts the connection if the peer does not close its end', async () => {
    const { transport, socket, peer } = await connect()
    peer.resume()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      transport.close()
      await new Promise((resolve) => peer.once('end', resolve))
      expect(socket.destroyed).toBe(false)

      vi.advanceTimersByTime(5_000)
      expect(socket.destroyed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('terminates the connection at once', async () => {
    const { transport, socket } = await connect()
    transport.terminate()
    expect(socket.destroyed).toBe(true)
    expect(await readAll(transport.readable)).toBe('')
  })
})
