/** Accepts the connections of one transport. */
export type Listener = {
  /** The port the listener is bound to, once {@link start} has resolved. */
  readonly boundPort: number
  /** Starts listening. Resolves when the listener accepts connections. */
  start(): Promise<void>
  /** Stops listening. */
  stop(): Promise<void>
  /** Abruptly ends every open connection, while the listener keeps accepting new ones. */
  dropAllConnections(): void
}
