import type { DiagnosticDetails } from '../types/diagnosticDetails.js'

/** Raised when a server answers a service request with an error (OPC 10000-4 §7.34). */
export class ServiceError extends Error {
  constructor(
    message: string,
    /** Service result of the response. */
    readonly statusCode: number | undefined,
    /** Explanation of the server, if the request asked for it with `returnDiagnostics`. */
    readonly diagnostics?: DiagnosticDetails,
  ) {
    super(message)
    this.name = 'ServiceError'
  }
}
