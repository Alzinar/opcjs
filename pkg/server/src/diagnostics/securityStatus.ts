import { StatusCode } from 'opcjs-base'

const SEVERITY_BAD = 0x8000_0000

const SECURITY_STATUS_CODES: ReadonlySet<StatusCode> = new Set([
  StatusCode.BadApplicationSignatureInvalid,
  StatusCode.BadCertificateUriInvalid,
  StatusCode.BadIdentityChangeNotSupported,
  StatusCode.BadIdentityTokenInvalid,
  StatusCode.BadIdentityTokenRejected,
  StatusCode.BadNonceInvalid,
  StatusCode.BadSecureChannelIdInvalid,
  StatusCode.BadSecurityChecksFailed,
  StatusCode.BadSecurityModeInsufficient,
  StatusCode.BadSecurityPolicyRejected,
  StatusCode.BadUserAccessDenied,
  StatusCode.BadUserSignatureInvalid,
])

/** Whether a StatusCode has the severity Bad. */
export function isBad(statusCode: StatusCode): boolean {
  return (statusCode & SEVERITY_BAD) !== 0
}

/** Whether a request with this service result was rejected due to security constraints. */
export function isSecurityStatus(statusCode: StatusCode): boolean {
  return SECURITY_STATUS_CODES.has(statusCode)
}
