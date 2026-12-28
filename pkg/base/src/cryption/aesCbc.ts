/**
 * AES in CBC mode without padding, on top of WebCrypto. Conformance units
 * "SymmetricEncryptionAlgorithm_AES128-CBC" and "SymmetricEncryptionAlgorithm_AES256-CBC".
 *
 * OPC UA pads messages itself (OPC 10000-6 §6.7.2.5.1), but WebCrypto always applies PKCS#7
 * padding. Both functions therefore add or remove one PKCS#7 padding block around the call.
 */
import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/** Length of an AES-128 key in bytes. */
export const AES128_KEY_LENGTH = 16

/** Length of an AES-256 key in bytes. */
export const AES256_KEY_LENGTH = 32

/** Length of an AES block, and of the initialization vector, in bytes. */
export const AES_BLOCK_SIZE = 16

/**
 * Imports a raw key for {@link encryptAesCbc} and {@link decryptAesCbc}.
 *
 * @param keyLength - Key length demanded by the SecurityPolicy, in bytes.
 * @throws {RangeError} If the key has another length.
 */
export async function importAesCbcKey(rawKey: Uint8Array, keyLength: number): Promise<CryptoKey> {
  if (rawKey.length !== keyLength) {
    throw new RangeError(`Expected an AES key of ${keyLength} bytes, got ${rawKey.length}.`)
  }
  return crypto.subtle.importKey('raw', rawKey as Uint8Array<ArrayBuffer>, 'AES-CBC', false, [
    'encrypt',
    'decrypt',
  ])
}

async function encryptWithPkcs7(
  key: CryptoKey,
  iv: Uint8Array,
  plainText: Uint8Array,
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: iv as Uint8Array<ArrayBuffer> },
      key,
      plainText as Uint8Array<ArrayBuffer>,
    ),
  )
}

/**
 * Encrypts `plainText`, which must already be padded.
 *
 * @returns Ciphertext with the same length as `plainText`.
 * @throws {RangeError} If the length is not a multiple of the block size.
 */
export async function encryptAesCbc(
  key: CryptoKey,
  iv: Uint8Array,
  plainText: Uint8Array,
): Promise<Uint8Array> {
  if (plainText.length % AES_BLOCK_SIZE !== 0) {
    throw new RangeError('AES-CBC plaintext must be a multiple of the block size.')
  }
  const padded = await encryptWithPkcs7(key, iv, plainText)
  return padded.subarray(0, plainText.length)
}

/**
 * Decrypts `cipherText` and leaves any padding in place.
 *
 * @returns Plaintext with the same length as `cipherText`.
 * @throws {SecurityChecksFailedError} If the ciphertext is empty or not a multiple of the block
 *   size.
 */
export async function decryptAesCbc(
  key: CryptoKey,
  iv: Uint8Array,
  cipherText: Uint8Array,
): Promise<Uint8Array> {
  if (cipherText.length === 0 || cipherText.length % AES_BLOCK_SIZE !== 0) {
    throw new SecurityChecksFailedError()
  }
  // Encrypting nothing yields exactly one PKCS#7 padding block. Chained to the last ciphertext
  // block it makes WebCrypto accept, and strip, valid padding whatever the message contains.
  const paddingBlock = await encryptWithPkcs7(
    key,
    cipherText.subarray(cipherText.length - AES_BLOCK_SIZE),
    new Uint8Array(0),
  )
  const padded = new Uint8Array(cipherText.length + AES_BLOCK_SIZE)
  padded.set(cipherText)
  padded.set(paddingBlock, cipherText.length)
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: iv as Uint8Array<ArrayBuffer> },
      key,
      padded,
    ),
  )
}
