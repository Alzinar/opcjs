/**
 * The part of the `Socket` of `node:net` that {@link TcpTransport} uses. Declared here, so that
 * applications for browsers do not need the type definitions of Node.js.
 */
export type TcpSocketLike = {
  readonly connecting: boolean
  /** Whether the socket was never connected, or is still connecting. */
  readonly pending: boolean
  readonly writable: boolean
  connect(options: { host: string; port: number }): unknown
  /** @returns Whether more data can be written without waiting for the `drain` event. */
  write(data: Uint8Array): boolean
  end(): unknown
  destroy(): unknown
  pause(): unknown
  resume(): unknown
  setNoDelay(noDelay: boolean): unknown
  setKeepAlive(enable: boolean, initialDelay: number): unknown
  on(event: 'data', listener: (data: Uint8Array) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'connect' | 'close' | 'drain', listener: () => void): unknown
  off(event: 'connect' | 'close' | 'drain', listener: () => void): unknown
}
