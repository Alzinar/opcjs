import { SecurityChecksFailedError } from '../cryption/securityChecksFailedError.js'
import { areBytesEqual, concatBytes } from '../utils/bytes.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import { hideFailureReason } from './encryptedSecret.js'
import type { SecurityPolicy } from './securityPolicy.js'

/** Longest secret allowed in the legacy format (OPC 10000-4 §7.40.2.1). */
export const MAX_LEGACY_SECRET_LENGTH = 64

const LENGTH_FIELD_SIZE = 4

/**
 * Longest encrypted secret that is decrypted. Each of its blocks costs an RSA operation, which
 * anyone could make the server repeat otherwise.
 */
const MAX_ENCRYPTED_LENGTH = 2048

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

/**
 * Decrypts a secret created by {@link encryptTokenSecret}.
 *
 * Secrets of more than 64 bytes are accepted, because some clients do not support any other format.
 *
 * @param policy - SecurityPolicy selected by the UserTokenPolicy.
 * @param server - Identity whose certificate the secret was encrypted for.
 * @param serverNonce - Last nonce sent in a CreateSession or ActivateSession response.
 * @returns The secret, e.g. the UTF-8 encoded password.
 * @throws {SecurityChecksFailedError} If the secret is invalid. The reason is not disclosed.
 */
export async function decryptTokenSecret(
  policy: SecurityPolicy,
  server: ApplicationIdentity,
  encrypted: Uint8Array,
  serverNonce: Uint8Array,
): Promise<Uint8Array> {
  return hideFailureReason(async () => {
    if (encrypted.length > MAX_ENCRYPTED_LENGTH) {
      throw new SecurityChecksFailedError()
    }
    const plainText = await policy.decrypt(server, encrypted)
    const view = new DataView(plainText.buffer, plainText.byteOffset, plainText.byteLength)
    const end = LENGTH_FIELD_SIZE + view.getUint32(0, true)
    const nonceOffset = end - serverNonce.length
    const isValid =
      end <= plainText.length &&
      nonceOffset >= LENGTH_FIELD_SIZE &&
      areBytesEqual(plainText.subarray(nonceOffset, end), serverNonce) &&
      // Clients should not add padding. If they do, it has to be zero.
      plainText.subarray(end).every((value) => value === 0)
    if (!isValid) {
      throw new SecurityChecksFailedError()
    }
    return plainText.slice(LENGTH_FIELD_SIZE, nonceOffset)
  })
}
