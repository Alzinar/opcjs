import { createServer as createHttpServer, STATUS_CODES } from 'node:http'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import { createServer as createHttpsServer, Server as HttpsServer } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'

import { getLogger } from 'opcjs-base'
import { WebSocketServer } from 'ws'
import type { WebSocket as WsWebSocket } from 'ws'

import type { Listener } from './listener.js'
import type { TlsOptions } from './tlsOptions.js'

const UPGRADE_REQUIRED = 426

/** Optional settings of a {@link WebSocketListener}. */
export type WebSocketListenerOptions = {
  /** Makes the listener accept `wss://` connections. Without it, only `ws://` works. */
  tls?: TlsOptions
  /** Time a client may take for the TLS handshake, in milliseconds. Default: 10 000. */
  tlsHandshakeTimeoutMs?: number
}

/**
 * Listens for incoming OPC UA WebSocket connections (OPC UA Part 6 §7.5), with or without TLS.
 *
 * Uses the `ws` npm package on top of an HTTP or HTTPS server of Node.js. For each accepted
 * connection, the {@link onConnection} callback is invoked with the raw `ws.WebSocket` instance and
 * the network address of the client; the caller is responsible for creating a
 * {@link ConnectionHandler} from it.
 */
export class WebSocketListener implements Listener {
  private readonly logger = getLogger('transport.WebSocketListener')
  private httpServer?: HttpServer | HttpsServer
  private webSocketServer?: WebSocketServer
  /** All TCP connections, including those on which no WebSocket was opened yet. */
  private readonly sockets = new Set<Socket>()
  private _boundPort = 0

  /**
   * The actual TCP port the server is listening on.
   * Equals the configured port once {@link start} resolves; when the configured
   * port is `0` the OS-assigned port is returned.
   */
  get boundPort(): number {
    return this._boundPort
  }

  /**
   * Starts listening. Resolves when the server is bound and ready to accept
   * connections. Rejects if the port is in use, or the TLS certificate cannot be used.
   */
  public async start(): Promise<void> {
    const httpServer = this.createHttpServer()
    httpServer.on('connection', (socket: Socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    const webSocketServer = new WebSocketServer({ server: httpServer, path: this.path })
    webSocketServer.on('connection', (ws: WsWebSocket, request: IncomingMessage) => {
      this.logger.info(`Accepted WebSocket connection`)
      this.onConnection(ws, request.socket.remoteAddress)
    })
    this.httpServer = httpServer
    this.webSocketServer = webSocketServer

    await new Promise<void>((resolve, reject) => {
      // The WebSocketServer passes on the errors of the HTTP server.
      webSocketServer.on('error', (err: Error) => {
        this.logger.error('WebSocket server error:', err)
        reject(err)
      })
      httpServer.listen(this.port, resolve)
    })
    this._boundPort = (httpServer.address() as AddressInfo).port
    const scheme = this.options.tls ? 'wss' : 'ws'
    this.logger.info(`WebSocket server (${scheme}) listening on port ${this._boundPort}, path ${this.path}`)
  }

  /**
   * Uses another TLS certificate for new connections, for example a renewed one. Existing connections
   * are not affected.
   *
   * @throws If the listener does not use TLS, or the certificate cannot be used. The previous one stays
   *   in use then.
   */
  public setTlsCertificate(tls: TlsOptions): void {
    if (!(this.httpServer instanceof HttpsServer)) {
      throw new Error('The WebSocket server does not use TLS')
    }
    checkTlsOptions(tls)
    this.httpServer.setSecureContext(tls)
  }

  /** Abruptly terminates every open client connection while the listener keeps accepting new ones. */
  public dropAllConnections(): void {
    for (const client of this.webSocketServer?.clients ?? []) {
      client.terminate()
    }
  }

  /** Stops listening and ends every open connection. */
  public async stop(): Promise<void> {
    const { httpServer, webSocketServer } = this
    this.httpServer = undefined
    this.webSocketServer = undefined
    if (!httpServer?.listening) {
      return
    }
    webSocketServer?.close()
    const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()))
    // Node.js would wait for the clients to close them.
    for (const socket of this.sockets) {
      socket.destroy()
    }
    await closed
    this.logger.info('WebSocket server stopped.')
  }

  private createHttpServer(): HttpServer | HttpsServer {
    const { tls, tlsHandshakeTimeoutMs = 10_000 } = this.options
    if (!tls) {
      return createHttpServer(refuseWithoutWebSocket)
    }
    checkTlsOptions(tls)
    const httpsServer = createHttpsServer({ ...tls, handshakeTimeout: tlsHandshakeTimeoutMs }, refuseWithoutWebSocket)
    httpsServer.on('tlsClientError', (error) => {
      // Mostly a client that does not trust the certificate, or that connects without TLS.
      this.logger.warn(`TLS handshake with a client failed: ${error.message}`)
    })
    return httpsServer
  }

  constructor(
    private readonly port: number,
    private readonly path: string,
    private readonly onConnection: (ws: WsWebSocket, clientAddress?: string) => void,
    private readonly options: WebSocketListenerOptions = {},
  ) {}
}

/** Answers plain HTTP requests: there is nothing but WebSockets here. */
function refuseWithoutWebSocket(_request: IncomingMessage, response: ServerResponse): void {
  response.writeHead(UPGRADE_REQUIRED, { 'Content-Type': 'text/plain' }).end(STATUS_CODES[UPGRADE_REQUIRED])
}

/** Node.js would start without a certificate, and then fail each handshake. */
function checkTlsOptions({ cert, key }: TlsOptions): void {
  if (!cert?.length || !key?.length) {
    throw new Error('TLS needs a certificate (cert) and its private key (key)')
  }
}
