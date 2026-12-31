import type { MessageTransport } from './messageTransport'
import type { TcpSocketLike } from './tcp/tcpSocketLike'
import { TcpTransport } from './tcp/tcpTransport'
import { WebSocketFascade } from './ws/webSocketFascade'
import { createWebSocketTransport } from './ws/webSocketTransport'

/** Port of `opc.tcp://` URLs without one, as registered with the IANA. */
const DEFAULT_TCP_PORT = 4840

/** Transport of a client, which is not connected yet. */
export type ClientTransport = {
  transport: MessageTransport
  /** @throws {ChannelClosedError} If the server cannot be reached. */
  connect: () => Promise<void>
}

/**
 * Creates the transport for the URL of a server: TCP for `opc.tcp://`, and otherwise a WebSocket.
 *
 * @throws If the URL is invalid, or needs TCP and the platform has none, like browsers.
 */
export function createClientTransport(endpointUrl: string): ClientTransport {
  const url = new URL(endpointUrl)
  if (url.protocol !== 'opc.tcp:') {
    const webSocket = new WebSocketFascade({ endpoint: endpointUrl })
    return { transport: createWebSocketTransport(webSocket), connect: () => webSocket.connect() }
  }

  const transport = new TcpTransport(createTcpSocket())
  // URLs contain IPv6 addresses in brackets, which are not part of the address.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  const port = Number(url.port || DEFAULT_TCP_PORT)
  return { transport, connect: () => transport.connect(host, port) }
}

/**
 * Does not import `node:net`: bundlers for browsers would fail to resolve it, although an application
 * there never gets here.
 */
function createTcpSocket(): TcpSocketLike {
  const { process } = globalThis as { process?: Partial<NodeJS.Process> }
  const net = process?.getBuiltinModule?.('node:net')
  if (!net) {
    throw new Error(
      'opc.tcp:// needs Node.js 20.16, 22.3 or later. Browsers can only connect to opc.wss:// endpoints.',
    )
  }
  return new net.Socket()
}
