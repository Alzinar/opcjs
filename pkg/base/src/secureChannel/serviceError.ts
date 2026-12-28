/** Raised when a server answers a service request with an error (OPC 10000-4 §7.34). */
export class ServiceError extends Error {
  constructor(
    message: string,
    /** Service result of the response. */
    readonly statusCode: number | undefined,
  ) {
    super(message)
    this.name = 'ServiceError'
  }
}
