import {
  encryptRsaSecret,
  encryptTokenSecret,
  findSecurityPolicy,
  isSessionNonceValid,
  IssuedIdentityToken,
  MAX_LEGACY_SECRET_LENGTH,
  MessageSecurityModeEnum,
  SECURITY_POLICY_NONE_URI,
  ServiceError,
  splitCertificateChain,
  StatusCode,
  UserNameIdentityToken,
} from 'opcjs-base'
import type { EndpointDescription, UserIdentityToken, UserTokenPolicy } from 'opcjs-base'

/**
 * How the secret of a token is sent (OPC 10000-4 §7.40.2): as it is, in the legacy format, which
 * only suits passwords of up to 64 bytes, or as RsaEncryptedSecret.
 */
export type SecretFormat = 'clearText' | 'legacy' | 'rsaEncryptedSecret'

/**
 * Encrypts the secret of a user identity token as demanded by its UserTokenPolicy
 * (OPC 10000-4 §7.40.4 and §7.40.6, Table 189). Tokens without a secret are left unchanged.
 *
 * @param token - Token to modify.
 * @param tokenPolicy - Policy selected from `endpoint.userIdentityTokens`.
 * @param endpoint - Endpoint of the Session. Its certificate must have been validated.
 * @param serverNonce - Last nonce returned by CreateSession or ActivateSession.
 * @returns The format of the secret, or `undefined` if the token has none.
 * @throws If the secret cannot be protected as demanded.
 */
export async function protectUserToken(
  token: UserIdentityToken,
  tokenPolicy: UserTokenPolicy,
  endpoint: EndpointDescription,
  serverNonce: Uint8Array | null | undefined,
): Promise<SecretFormat | undefined> {
  if (!(token instanceof UserNameIdentityToken) && !(token instanceof IssuedIdentityToken)) {
    return undefined
  }

  // The policy of the channel applies if the token policy names none.
  const policyUri =
    tokenPolicy.securityPolicyUri || endpoint.securityPolicyUri || SECURITY_POLICY_NONE_URI
  if (policyUri === SECURITY_POLICY_NONE_URI) {
    if (endpoint.securityMode === MessageSecurityModeEnum.Sign) {
      throw new Error('The server demands an unencrypted secret on a channel that only signs.')
    }
    token.encryptionAlgorithm = null
    return 'clearText'
  }

  const policy = findSecurityPolicy(policyUri)
  if (!policy) {
    throw new Error(`The user token requires the unsupported SecurityPolicy ${policyUri}.`)
  }
  if (!endpoint.serverCertificate?.length || !isSessionNonceValid(serverNonce)) {
    throw new Error('The server provided no certificate or nonce to encrypt the user token with.')
  }
  const [serverCertificate] = splitCertificateChain(endpoint.serverCertificate)
  policy.checkCertificate(serverCertificate)

  if (token instanceof IssuedIdentityToken) {
    const secret = token.tokenData ?? new Uint8Array(0)
    token.tokenData = await encryptRsaSecret(policy, serverCertificate, secret, serverNonce)
    token.encryptionAlgorithm = null
    return 'rsaEncryptedSecret'
  }

  const secret = token.password ?? new Uint8Array(0)
  const isLegacy = secret.length <= MAX_LEGACY_SECRET_LENGTH
  const encrypt = isLegacy ? encryptTokenSecret : encryptRsaSecret
  token.password = await encrypt(policy, serverCertificate, secret, serverNonce)
  token.encryptionAlgorithm = policy.asymmetricEncryptionUri
  return isLegacy ? 'legacy' : 'rsaEncryptedSecret'
}

/**
 * Prepares a token for a second attempt, if the server may have failed to understand the first.
 *
 * A password in the EncryptedSecret format names the AsymmetricEncryptionAlgorithm like any other
 * encrypted password (OPC 10000-4 Table 188). The UA-.NETStandard stack 2.0 expects no algorithm
 * in this case, and otherwise reports `BadIdentityTokenInvalid`, i.e. that it could not decrypt
 * the password. The secret itself stays encrypted as before.
 *
 * @returns Whether `token` was changed, so that sending it again makes sense.
 */
export function omitAlgorithmOfLongPassword(
  token: UserIdentityToken,
  format: SecretFormat | undefined,
  error: unknown,
): boolean {
  const isAffected =
    token instanceof UserNameIdentityToken &&
    format === 'rsaEncryptedSecret' &&
    error instanceof ServiceError &&
    error.statusCode === StatusCode.BadIdentityTokenInvalid
  if (isAffected) {
    token.encryptionAlgorithm = null
  }
  return isAffected
}
