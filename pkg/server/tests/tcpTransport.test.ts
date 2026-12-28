import { type AddressInfo, connect, createServer, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { BinaryWriter, GetEndpointsRequest, MsgHello, RequestHeader, StatusCode } from 'opcjs-base'

import type { ServerOptions } from '../src/configuration/configurationServer.js'
import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import { TRANSPORT_PROFILE_TCP, TRANSPORT_PROFILE_WS } from '../src/services/constants.js'
import { DiscoveryService } from '../src/services/discoveryService.js'

const silentLoggerFactory = {
  getLogger: () => new Proxy({}, { get: () => () => undefined }),
} as never

let server: OpcUaServer | undefined

async function start(options: Partial<ServerOptions> = {}): Promise<{ server: OpcUaServer; port: number }> {
  server = new OpcUaServer({
    productName: 'TestServer',
    port: 0,
    tcpPort: 0,
    loggerFactory: silentLoggerFactory,
    ...options,
  })
  await server.start()
  return { server, port: Number(new URL(server.endpointUrls.at(-1) as string).port) }
}

afterEach(async () => {
  await server?.stop()
  server = undefined
})

function makeHello(receiveBufferSize = 65_536, sendBufferSize = 65_536, url = 'opc.tcp://localhost'): Buffer {
  const writer = new BinaryWriter()
  new MsgHello(0, receiveBufferSize, sendBufferSize, 0, 0, url).encode(writer)
  return Buffer.from(writer.getData())
}

function makeHeader(type: string, size: number): Buffer {
  const header = Buffer.alloc(8)
  header.write(type)
  header.writeUInt32LE(size, 4)
  return header
}

/** Sends the data and returns everything the server answers until it closes the connection. */
async function exchange(port: number, ...data: Buffer[]): Promise<Buffer> {
  const socket = connect(port, 'localhost')
  const received: Buffer[] = []
  socket.on('data', (chunk) => received.push(chunk))
  for (const chunk of data) socket.write(chunk)
  await new Promise((resolve, reject) => socket.on('close', resolve).on('error', reject))
  return Buffer.concat(received)
}

function readError(data: Buffer): StatusCode {
  expect(data.toString('latin1', 0, 4)).toBe('ERRF')
  expect(data.readUInt32LE(4)).toBe(data.length)
  return data.readUInt32LE(8)
}

describe('TCP endpoint', () => {
  it('is offered next to the one for WebSockets, or instead of it', async () => {
    const both = await start()
    expect(both.server.endpointUrls).toEqual([
      expect.stringMatching(/^opc\.wss:\/\/localhost:[1-9]\d*\/opcua$/),
      expect.stringMatching(/^opc\.tcp:\/\/localhost:[1-9]\d*\/opcua$/),
    ])
    expect(both.server.endpointUrl).toBe(both.server.endpointUrls[0])
    await both.server.stop()

    const tcpOnly = await start({ allowWebSocket: false })
    expect(tcpOnly.server.endpointUrls).toEqual([expect.stringMatching(/^opc\.tcp:/)])
    await tcpOnly.server.stop()

    const webSocketOnly = await start({ tcpPort: undefined })
    expect(webSocketOnly.server.endpointUrls).toEqual([expect.stringMatching(/^opc\.wss:/)])
  })

  it('is needed if WebSockets are not allowed', async () => {
    await expect(start({ allowWebSocket: false, tcpPort: undefined })).rejects.toThrow('Nobody could connect')
  })

  it('makes start() fail if its port is in use, without leaving the other one open', async () => {
    const blocker: Server = createServer()
    const free: Server = createServer()
    await Promise.all([blocker, free].map((s) => new Promise<void>((resolve) => s.listen(0, resolve))))
    const [tcpPort, port] = [blocker, free].map((s) => (s.address() as AddressInfo).port)
    await new Promise((resolve) => free.close(resolve))
    try {
      await expect(start({ port, tcpPort })).rejects.toMatchObject({ code: 'EADDRINUSE' })
      const socket = connect(port, 'localhost')
      await expect(new Promise((resolve, reject) => socket.on('connect', resolve).on('error', reject))).rejects.toThrow()
    } finally {
      await new Promise((resolve) => blocker.close(resolve))
    }
  })

  it('is closed with its connections when the server stops', async () => {
    const { server, port } = await start()
    const closed = exchange(port, makeHello())
    await new Promise((resolve) => setTimeout(resolve, 50))
    await server.stop()
    expect((await closed).toString('latin1', 0, 4)).toBe('ACKF')
  })
})

describe('handshake', () => {
  it('limits what each side sends to what the other one receives', async () => {
    const { server, port } = await start()
    const answer = exchange(port, makeHello(8192, 100_000))
    await new Promise((resolve) => setTimeout(resolve, 50))
    server.dropAllConnections()

    const ack = await answer
    expect(ack.readUInt32LE(12)).toBe(65_536) // ReceiveBufferSize
    expect(ack.readUInt32LE(16)).toBe(8192) // SendBufferSize
  })

  it('accepts a Hello message that arrives in pieces', async () => {
    const { server, port } = await start()
    const hello = makeHello()
    const answer = exchange(port, hello.subarray(0, 5), hello.subarray(5, 20), hello.subarray(20))
    await new Promise((resolve) => setTimeout(resolve, 50))
    server.dropAllConnections()
    expect((await answer).toString('latin1', 0, 4)).toBe('ACKF')
  })

  it.each<[string, Buffer, StatusCode]>([
    ['another protocol', Buffer.from('GET / HTTP/1.1\r\n\r\n'), StatusCode.BadTcpMessageTypeInvalid],
    ['a message before the Hello message', makeHeader('MSGF', 8), StatusCode.BadTcpMessageTypeInvalid],
    ['a huge message', makeHeader('HELF', 0x7fffffff), StatusCode.BadTcpMessageTooLarge],
    ['buffers that are too small', makeHello(1023), StatusCode.BadConnectionRejected],
    ['a very long URL', makeHello(65_536, 65_536, 'x'.repeat(4097)), StatusCode.BadTcpEndpointUrlInvalid],
  ])('rejects %s', async (_name, data, statusCode) => {
    const { port } = await start()
    expect(readError(await exchange(port, data))).toBe(statusCode)
  })

  it('rejects a second Hello message', async () => {
    const { port } = await start()
    const received = await exchange(port, makeHello(), makeHello())
    expect(received.toString('latin1', 0, 4)).toBe('ACKF')
    expect(readError(received.subarray(28))).toBe(StatusCode.BadTcpMessageTypeInvalid)
  })

  it('must not take too long', async () => {
    const { port } = await start({ helloTimeoutMs: 50 })
    expect(readError(await exchange(port))).toBe(StatusCode.BadTimeout)
  })
})

describe('GetEndpoints', () => {
  const urls = ['opc.wss://localhost:1/opcua', 'opc.tcp://localhost:2/opcua']

  async function getProfiles(profileUris: string[]): Promise<[string | null, string | null][]> {
    const service = new DiscoveryService(ConfigurationServer.getSimple('Test', 'test', silentLoggerFactory), urls)
    const request = new GetEndpointsRequest()
    request.requestHeader = new RequestHeader()
    request.profileUris = profileUris
    const { endpoints } = await service.getEndpoints(request)
    return endpoints.map(({ endpointUrl, transportProfileUri }) => [endpointUrl, transportProfileUri])
  }

  it('returns the endpoints of all transports, or of the requested ones', async () => {
    const [webSocket, tcp] = [[urls[0], TRANSPORT_PROFILE_WS], [urls[1], TRANSPORT_PROFILE_TCP]]
    expect(await getProfiles([])).toEqual([webSocket, tcp])
    expect(await getProfiles([TRANSPORT_PROFILE_TCP])).toEqual([tcp])
  })
})
