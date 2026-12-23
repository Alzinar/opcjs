import { SecureChannelError } from 'opcjs-base'

/**
 * Thrown when the server answers the Hello message with an Error message, e.g. because it does not
 * know the endpoint URL (OPC 10000-6 §7.1.2.5). `statusCode` is the one sent by the server.
 */
export class HelloRejectedError extends SecureChannelError {
  constructor(message: string, statusCode: number) {
    super(message, statusCode)
    this.name = 'HelloRejectedError'
  }
}
