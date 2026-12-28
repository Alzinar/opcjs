import { StatusCode } from '../types/statusCode.js'

/** Raised when a certificate does not meet the requirements of a SecurityPolicy. */
export class CertificatePolicyError extends Error {
  readonly statusCode = StatusCode.BadCertificatePolicyCheckFailed

  constructor(message: string) {
    super(message)
    this.name = 'CertificatePolicyError'
  }
}
