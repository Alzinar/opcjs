import { concatBytes } from '../utils/bytes.js'

import type { SecurityPolicy } from './securityPolicy.js'

/** Longest secret allowed in the legacy format (OPC 10000-4 §7.40.2.1). */
export const MAX_LEGACY_SECRET_LENGTH = 64

const LENGTH_FIELD_SIZE = 4

/**
 * Encrypts the secret of a UserIdentityToken in the Legacy Encrypted Token Secret Format
 * (OPC 10000-4 §7.40.2.2). It is only allowed for passwords.
 *
 * @param policy - SecurityPolicy selected by the UserTokenPolicy.
 * @param serverCertificate - Trusted certificate of the server, without issuers.
 * @param secret - The secret, e.g. the UTF-8 encoded password.
 * @param serverNonce - Last nonce returned by CreateSession or ActivateSession.
 * @throws {RangeError} If the secret exceeds 64 bytes. Such secrets need `encryptRsaSecret`.
 */
export async function encryptTokenSecret(
  policy: SecurityPolicy,
  serverCertificate: Uint8Array,
  secret: Uint8Array,
  serverNonce: Uint8Array,
): Promise<Uint8Array> {
  if (secret.length > MAX_LEGACY_SECRET_LENGTH) {
    throw new RangeError(
      `The legacy format is limited to secrets of ${MAX_LEGACY_SECRET_LENGTH} bytes.`,
    )
  }
  const length = new Uint8Array(LENGTH_FIELD_SIZE)
  new DataView(length.buffer).setUint32(0, secret.length + serverNonce.length, true)
  return policy.encrypt(serverCertificate, concatBytes(length, secret, serverNonce))
}
