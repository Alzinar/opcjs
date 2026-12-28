/**
 * Connection that carries the messages of the OPC UA Connection Protocol (OPC 10000-6 §7.1), either
 * over TCP or over a WebSocket.
 */
export type MessageTransport = {
  /**
   * Received bytes. A chunk may contain several messages or a part of one. Ends when the connection
   * is closed, after everything that was received before.
   */
  readonly readable: ReadableStream<Uint8Array>
  /** Bytes to send. The end of this stream closes the connection. */
  readonly writable: WritableStream<Uint8Array>
  /** Sends a message past {@link writable}. */
  send(data: Uint8Array): void
  /** Closes the connection after everything has been sent. */
  close(): void
  /** Closes the connection without waiting for the peer, if the platform supports that. */
  terminate(): void
}
