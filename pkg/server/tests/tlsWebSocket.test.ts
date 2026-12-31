import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { connect as connectTcp } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { connect as connectTls, type PeerCertificate } from 'node:tls'
import { BinaryWriter, createDefaultCertificateStore, MsgHello } from 'opcjs-base'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import type { ServerOptions } from '../src/configuration/configurationServer.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import type { TlsOptions } from '../src/transport/tlsOptions.js'

const silentLoggerFactory = {
  getLogger: () => new Proxy({}, { get: () => () => undefined }),
} as never

let first: TlsOptions
let second: TlsOptions
let server: OpcUaServer | undefined

function toPem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

async function createCertificate(commonName: string): Promise<TlsOptions> {
  const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-tls-'))
  try {
    const store = await createDefaultCertificateStore({ pkiBaseDir })
    await store.generateOwn({ applicationUri: 'urn:test', commonName, dnsNames: ['localhost'] })
    return {
      cert: toPem('CERTIFICATE', await readFile(path.join(pkiBaseDir, 'own', 'certs', 'own.der'))),
      key: toPem('PRIVATE KEY', await readFile(path.join(pkiBaseDir, 'own', 'private', 'own.key'))),
    }
  } finally {
    await rm(pkiBaseDir, { recursive: true })
  }
}

async function start(options: Partial<ServerOptions> = {}): Promise<{ server: OpcUaServer; port: number }> {
  server = new OpcUaServer({ productName: 'TestServer', port: 0, loggerFactory: silentLoggerFactory, ...options })
  await server.start()
  return { server, port: Number(new URL(server.endpointUrl).port) }
}

/** Opens a WebSocket that only accepts the certificate `ca`. */
async function open(scheme: 'ws' | 'wss', port: number, ca?: TlsOptions['cert']): Promise<WebSocket> {
  const socket = new WebSocket(`${scheme}://localhost:${port}/opcua`, 'opcua+uacp', { ca })
  await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject))
  return socket
}

/** Sends a Hello message and returns the type of the answer. */
async function sayHello(socket: WebSocket): Promise<string> {
  const writer = new BinaryWriter()
  new MsgHello(0, 65_536, 65_536, 0, 0, 'opc.wss://localhost').encode(writer)
  const answer = new Promise<Buffer>((resolve) => socket.once('message', resolve))
  socket.send(writer.getData())
  return (await answer).toString('latin1', 0, 3)
}

async function readCommonName(port: number): Promise<string | string[]> {
  const socket = connectTls({ port, host: 'localhost', rejectUnauthorized: false })
  const certificate = await new Promise<PeerCertificate>((resolve, reject) => {
    socket.on('secureConnect', () => resolve(socket.getPeerCertificate())).on('error', reject)
  })
  socket.destroy()
  return certificate.subject.CN
}

function waitForClose(socket: { on(event: 'close', listener: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => socket.on('close', () => resolve()))
}

beforeAll(async () => {
  [first, second] = await Promise.all([createCertificate('first'), createCertificate('second')])
})

afterEach(async () => {
  await server?.stop()
  server = undefined
})

describe('WebSocket with TLS', () => {
  it('works for a client that trusts the certificate', async () => {
    const { server, port } = await start({ tls: first })
    expect(server.endpointUrl).toBe(`opc.wss://localhost:${port}/opcua`)
    expect(await sayHello(await open('wss', port, first.cert))).toBe('ACK')
  })

  it('is refused by a client that does not trust the certificate, which does not affect others', async () => {
    const { port } = await start({ tls: first })
    await expect(open('wss', port)).rejects.toThrow(/self-signed/)
    expect(await sayHello(await open('wss', port, first.cert))).toBe('ACK')
  })

  it('replaces the one without TLS', async () => {
    const { port } = await start({ tls: first })
    await expect(open('ws', port)).rejects.toThrow()
  })

  it('needs a certificate and the key that belongs to it', async () => {
    await expect(start({ tls: { ...first, key: second.key } })).rejects.toThrow()
    await expect(start({ tls: { ...first, key: '' } })).rejects.toThrow('TLS needs a certificate')
    await expect(start({ tls: { cert: 'nonsense', key: first.key } })).rejects.toThrow()
  })

  it('is not possible if WebSockets are not allowed', async () => {
    await expect(start({ tls: first, allowWebSocket: false, tcpPort: 0 })).rejects.toThrow('only available for WebSockets')
  })

  it('closes a connection without a TLS handshake after a while', async () => {
    const { port } = await start({ tls: first, helloTimeoutMs: 100 })
    const socket = connectTcp(port, 'localhost')
    await waitForClose(socket.resume())
  })
})

describe('setTlsCertificate()', () => {
  it('changes the certificate for new connections, but keeps the existing ones', async () => {
    const { server, port } = await start({ tls: first })
    const socket = await open('wss', port, first.cert)
    expect(await readCommonName(port)).toBe('first')

    server.setTlsCertificate(second)

    expect(await readCommonName(port)).toBe('second')
    expect(await sayHello(socket)).toBe('ACK')
  })

  it('keeps the previous certificate if the new one cannot be used', async () => {
    const { server, port } = await start({ tls: first })
    expect(() => server.setTlsCertificate({ ...second, key: first.key })).toThrow()
    expect(() => server.setTlsCertificate({ ...second, cert: '' })).toThrow('TLS needs a certificate')
    expect(await readCommonName(port)).toBe('first')
  })

  it('applies to the next start as well', async () => {
    const { server } = await start({ tls: first })
    await server.stop()
    server.setTlsCertificate(second)
    await server.start()
    expect(await readCommonName(Number(new URL(server.endpointUrl).port))).toBe('second')
  })

  it('needs a server with TLS', async () => {
    const { server } = await start()
    expect(() => server.setTlsCertificate(first)).toThrow('does not use TLS')
  })
})

describe.each(['ws', 'wss'] as const)('WebSocket port (%s)', (scheme) => {
  const getOptions = (): Partial<ServerOptions> => (scheme === 'wss' ? { tls: first } : {})

  it('is closed with its connections when the server stops', async () => {
    const { server, port } = await start(getOptions())
    const socket = await open(scheme, port, first.cert)
    const withoutWebSocket = connectTcp(port, 'localhost')
    await new Promise((resolve) => withoutWebSocket.on('connect', resolve))
    const closed = Promise.all([waitForClose(socket), waitForClose(withoutWebSocket.resume())])

    await server.stop()

    await closed
    await expect(open(scheme, port, first.cert)).rejects.toThrow()
  })

  it('stays open when all connections are dropped', async () => {
    const { server, port } = await start(getOptions())
    const socket = await open(scheme, port, first.cert)
    const closed = waitForClose(socket)
    server.dropAllConnections()
    await closed
    expect(await sayHello(await open(scheme, port, first.cert))).toBe('ACK')
  })
})

it('answers a request without a WebSocket with "Upgrade Required"', async () => {
  const { port } = await start()
  const statusCode = await new Promise((resolve, reject) => {
    request({ port, host: 'localhost', path: '/opcua', agent: false }, (response) => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject).end()
  })
  expect(statusCode).toBe(426)
})
