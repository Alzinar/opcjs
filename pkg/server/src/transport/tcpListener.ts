import { createServer } from 'node:net'
import type { AddressInfo, Server, Socket } from 'node:net'

import { getLogger } from 'opcjs-base'

import type { Listener } from './listener.js'

/** Listens for incoming OPC UA connections over TCP (OPC UA Part 6 §7.2). */
export class TcpListener implements Listener {
  private readonly logger = getLogger('transport.TcpListener')
  private server?: Server
  private readonly sockets = new Set<Socket>()
  private _boundPort = 0

  /**
   * @param port - Port to listen on; the operating system chooses one if it is `0`
   * @param onConnection - Called with the socket and the network address of every client. Has to
   *   handle the errors of the socket.
   */
  constructor(
    private readonly port: number,
    private readonly onConnection: (socket: Socket, clientAddress?: string) => void,
  ) {}

  /** The port the listener is bound to, once {@link start} has resolved. */
  get boundPort(): number {
    return this._boundPort
  }

  /** Starts listening. Resolves when the listener accepts connections. */
  start(): Promise<void> {
    const server = createServer((socket) => {
      this.logger.info('Accepted TCP connection')
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      this.onConnection(socket, socket.remoteAddress)
    })
    this.server = server
    return new Promise<void>((resolve, reject) => {
      server.on('error', (error) => {
        this.logger.error('TCP server error:', error)
        reject(error)
      })
      server.listen(this.port, () => {
        this._boundPort = (server.address() as AddressInfo).port
        this.logger.info(`TCP server listening on port ${this._boundPort}`)
        resolve()
      })
    })
  }

  /** Abruptly ends every open connection, while the listener keeps accepting new ones. */
  dropAllConnections(): void {
    for (const socket of this.sockets) {
      socket.destroy()
    }
  }

  /** Stops listening and ends every open connection. */
  async stop(): Promise<void> {
    const { server } = this
    this.server = undefined
    if (!server?.listening) {
      return
    }
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    this.dropAllConnections()
    await closed
    this.logger.info('TCP server stopped.')
  }
}
