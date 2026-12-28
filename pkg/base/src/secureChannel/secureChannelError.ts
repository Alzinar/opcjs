/**
 * Raised when a SecureChannel cannot be opened or a received message must be rejected.
 * The channel has to be closed afterwards (OPC 10000-6 §6.7.7).
 */
export class SecureChannelError extends Error {
  constructor(
    message: string,
    /** Status code to report to the peer. */
    readonly statusCode: number,
  ) {
    super(message)
    this.name = 'SecureChannelError'
  }
}
