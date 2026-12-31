import { ChannelClosedError } from '../../secureChannel/pendingRequests'
import { getLogger } from '../../utils/logger/loggerProvider'
import type { MessageTransport } from '../messageTransport'
import type { TcpSocketLike } from './tcpSocketLike'

/** Received bytes that may wait for being processed. After that, the peer has to wait. */
const MAX_BUFFERED_BYTES = 256 * 1024

/** Time the peer may take to accept data, or to close its end of the connection. */
const MAX_SEND_STALL_MS = 30_000
const MAX_CLOSE_DELAY_MS = 5_000

/** Idle time after which the operating system checks whether the peer still exists. */
const KEEP_ALIVE_DELAY_MS = 30_000

/** Transport over TCP (OPC 10000-6 §7.2). Needs a socket of Node.js. */
export class TcpTransport implements MessageTransport {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
  private readonly logger = getLogger('transport.TcpTransport')
  private isClosing = false
  private lastError?: Error

  /** @param socket - Either connected, or new. In the latter case, call {@link connect}. */
  constructor(private readonly socket: TcpSocketLike) {
    // Messages are complete when they are written, so waiting for more data only delays them.
    socket.setNoDelay(true)
    socket.setKeepAlive(true, KEEP_ALIVE_DELAY_MS)
    // The close event always follows. Without a handler, the error would end the process.
    socket.on('error', (error) => {
      this.lastError = error
      this.logger.warn('TCP connection failed:', error)
    })

    this.readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => this.receive(controller),
        pull: () => void socket.resume(),
        cancel: () => this.close(),
      },
      new ByteLengthQueuingStrategy({ highWaterMark: MAX_BUFFERED_BYTES }),
    )
    this.writable = new WritableStream<Uint8Array>({
      write: (data) => this.write(data),
      close: () => this.close(),
      abort: () => this.close(),
    })
  }

  /**
   * Opens the connection of a new socket.
   *
   * @throws {ChannelClosedError} If the peer cannot be reached.
   */
  async connect(host: string, port: number, timeoutMs = 10_000): Promise<void> {
    if (this.isClosing) {
      throw new ChannelClosedError('The connection was closed before it was opened')
    }
    const { socket } = this
    let hasTimedOut = false
    const timer = setTimeout(() => {
      hasTimedOut = true
      this.terminate()
    }, timeoutMs)
    try {
      await new Promise<void>((resolve, reject) => {
        socket.on('connect', resolve)
        socket.on('close', () => {
          const reason = hasTimedOut ? `no answer within ${timeoutMs} ms` : describeError(this.lastError)
          reject(new ChannelClosedError(`Cannot connect to ${host}:${port}: ${reason}`))
        })
        socket.connect({ host, port })
      })
    } finally {
      clearTimeout(timer)
    }
  }

  send(data: Uint8Array): void {
    if (!this.socket.writable) {
      throw new ChannelClosedError('The TCP connection is not open')
    }
    this.socket.write(data)
  }

  /** Closes the connection. If the peer does not close its end as well, it is cut after a while. */
  close(): void {
    if (this.isClosing) {
      return
    }
    if (this.socket.pending) {
      this.terminate()
      return
    }
    this.isClosing = true
    const timer = setTimeout(() => this.socket.destroy(), MAX_CLOSE_DELAY_MS)
    this.socket.on('close', () => clearTimeout(timer))
    this.socket.end()
    // The end of the connection is only noticed after all received data has been read.
    this.socket.resume()
  }

  terminate(): void {
    this.isClosing = true
    this.socket.destroy()
  }

  private receive(controller: ReadableStreamDefaultController<Uint8Array>): void {
    this.socket.on('data', (data) => {
      if (this.isClosing) {
        return
      }
      controller.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      if ((controller.desiredSize ?? 0) <= 0) {
        this.socket.pause()
      }
    })
    this.socket.on('close', () => {
      this.isClosing = true
      try {
        // Not an error, even if there was one: that would discard what was received before. The last
        // message may be the one with which the peer says why it closes the connection.
        controller.close()
      } catch {
        // The stream was cancelled.
      }
    })
  }

  /** Waits until the peer accepts more data, so that a slow one does not fill the memory. */
  private async write(data: Uint8Array): Promise<void> {
    const { socket } = this
    if (!socket.writable) {
      throw new ChannelClosedError('The TCP connection is not open')
    }
    if (socket.write(data)) {
      return
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.logger.warn(`The peer accepted no data for ${MAX_SEND_STALL_MS} ms`)
        this.terminate()
      }, MAX_SEND_STALL_MS)
      const stopWaiting = (): void => {
        clearTimeout(timer)
        socket.off('drain', onDrain)
        socket.off('close', onClose)
      }
      const onDrain = (): void => {
        stopWaiting()
        resolve()
      }
      const onClose = (): void => {
        stopWaiting()
        reject(new ChannelClosedError('The TCP connection was closed while sending'))
      }
      socket.on('drain', onDrain)
      socket.on('close', onClose)
    })
  }
}

/** If a host name has several addresses, the error only says what happened with each of them. */
function describeError(error: Error | undefined): string {
  if (error instanceof AggregateError) {
    return error.errors.map((cause: unknown) => (cause as Error).message).join(', ')
  }
  return error?.message ?? 'the connection was closed'
}
