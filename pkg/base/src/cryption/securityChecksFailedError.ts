import { StatusCode } from '../types/statusCode.js'

/**
 * Raised when decryption or signature verification of received data fails
 * (OPC 10000-6 §6.7.7).
 *
 * Deliberately carries no reason and no `cause`: the reason must not be disclosed
 * (OPC 10000-6 §6.7.3), as telling failures apart enables padding oracle attacks
 * such as Manger's attack (RFC 3447 §7.1.2, note).
 *
 * The status code applies to SecureChannel messages. Code that decrypts a UserIdentityToken
 * must map it to the result codes of ActivateSession (OPC 10000-4 §5.7.3.3).
 */
export class SecurityChecksFailedError extends Error {
  readonly statusCode = StatusCode.BadSecurityChecksFailed

  constructor() {
    super('Security checks failed.')
    this.name = 'SecurityChecksFailedError'
  }
}
