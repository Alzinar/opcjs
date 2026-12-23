/**
 * RSA-OAEP with SHA-1 asymmetric encryption on top of WebCrypto (`crypto.subtle`), so it runs
 * in browsers and Node alike. Conformance unit "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1".
 *
 * MGF1 uses SHA-1 as well and the OAEP label is empty.
 *
 * NOTE: The conformance unit does not recommend this algorithm, because SHA-1 is broken, although
 * no exploit of it within OAEP is known. Use it only for the SecurityPolicies that require it.
 *
 * MinAsymmetricKeyLength and MaxAsymmetricKeyLength are SecurityPolicy parameters
 * (OPC 10000-6 §6.1, Table 49). The policy must check them, this module does not.
 */
import { parseCertificate } from '../certificates/certificateCrypto.js'

import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/** Algorithm URI of RSA-OAEP with SHA-1. */
export const RSA_OAEP_SHA1_URI = 'http://www.w3.org/2001/04/xmlenc#rsa-oaep'

const RSA_OAEP_SHA1_ALGORITHM = {
  name: 'RSA-OAEP',
  hash: 'SHA-1',
} as const

const SHA1_DIGEST_LENGTH = 20

/**
 * Imports the public key of a DER-encoded certificate for RSA-OAEP-SHA1 encryption
 * (conformance unit "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1").
 *
 * A separate import is needed because WebCrypto binds a key to one algorithm, so the
 * RSASSA-PKCS1-v1_5 keys of the certificate store cannot be reused for encryption.
 *
 * @param certificateDer - DER-encoded X.509 certificate with an RSA key.
 * @returns Public key usable with {@link encryptRsaOaepSha1}.
 * @throws If the bytes are not a certificate or its key is not an RSA key.
 */
export async function importRsaOaepSha1PublicKey(certificateDer: Uint8Array): Promise<CryptoKey> {
  const certificate = parseCertificate(certificateDer)
  return crypto.subtle.importKey(
    'spki',
    certificate.publicKey.rawData,
    RSA_OAEP_SHA1_ALGORITHM,
    true,
    ['encrypt'],
  )
}

/**
 * Imports a PKCS#8 DER-encoded RSA private key for RSA-OAEP-SHA1 decryption
 * (conformance unit "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1").
 *
 * A separate import is needed because WebCrypto binds a key to one algorithm, so the
 * RSASSA-PKCS1-v1_5 keys of the certificate store cannot be reused for decryption.
 *
 * @param pkcs8Der - PKCS#8 DER-encoded private key.
 * @returns Non-extractable private key usable with {@link decryptRsaOaepSha1}.
 * @throws If the bytes are not an RSA private key.
 */
export async function importRsaOaepSha1PrivateKey(pkcs8Der: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pkcs8Der as Uint8Array<ArrayBuffer>,
    RSA_OAEP_SHA1_ALGORITHM,
    false,
    ['decrypt'],
  )
}

// WebCrypto takes the hash from the key, so a key imported for e.g. SHA-256 would
// silently produce the wrong algorithm.
function assertRsaOaepSha1Key(key: CryptoKey, usage?: 'encrypt' | 'decrypt'): void {
  const { name, hash } = key.algorithm as Partial<RsaHashedKeyAlgorithm>
  if (name !== RSA_OAEP_SHA1_ALGORITHM.name || hash?.name !== RSA_OAEP_SHA1_ALGORITHM.hash) {
    throw new TypeError(
      `Expected an RSA-OAEP key with hash SHA-1, got ${name} with hash ${hash?.name ?? 'none'}.`,
    )
  }
  // Also tells public and private keys apart: only a public RSA-OAEP key can have the usage
  // 'encrypt' and only a private one 'decrypt'.
  if (usage && !key.usages.includes(usage)) {
    throw new TypeError(`Expected a key with usage '${usage}', got a ${key.type} key without it.`)
  }
}

/**
 * Size in bytes of one ciphertext block, which is the length k of the RSA modulus.
 *
 * @param key - RSA-OAEP-SHA1 public or private key.
 * @throws {TypeError} If the key is not an RSA-OAEP-SHA1 key.
 */
export function getRsaOaepSha1CipherTextBlockSize(key: CryptoKey): number {
  assertRsaOaepSha1Key(key)
  const { modulusLength } = key.algorithm as RsaHashedKeyAlgorithm
  return Math.ceil(modulusLength / 8)
}

/**
 * Maximum number of plaintext bytes in one block: k - 2 * hLen - 2 (RFC 3447 §7.1.1).
 *
 * @param key - RSA-OAEP-SHA1 public or private key.
 * @throws {TypeError} If the key is not an RSA-OAEP-SHA1 key.
 * @throws {RangeError} If the key is too small to hold any plaintext.
 */
export function getRsaOaepSha1PlainTextBlockSize(key: CryptoKey): number {
  const blockSize = getRsaOaepSha1CipherTextBlockSize(key) - 2 * SHA1_DIGEST_LENGTH - 2
  // The key may come from a peer certificate; a block size below 1 would never consume input.
  if (blockSize < 1) {
    throw new RangeError('RSA key is too small for RSA-OAEP with SHA-1.')
  }
  return blockSize
}

/**
 * Runs `processBlock` over consecutive blocks of `input` and concatenates the results.
 * The last block may be shorter; empty input is processed as one empty block.
 */
async function processBlocks(
  input: Uint8Array,
  blockSize: number,
  processBlock: (block: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>,
): Promise<Uint8Array> {
  const results: Uint8Array[] = []
  let offset = 0
  let resultLength = 0

  // Sequential on purpose instead of Promise.all: the input is untrusted, so at most one
  // RSA operation is in flight and a bad block stops the work.
  do {
    const block = input.subarray(offset, offset + blockSize) as Uint8Array<ArrayBuffer>
    const result = new Uint8Array(await processBlock(block))
    results.push(result)
    resultLength += result.length
    offset += blockSize
  } while (offset < input.length)

  const output = new Uint8Array(resultLength)
  let position = 0
  for (const result of results) {
    output.set(result, position)
    position += result.length
  }
  return output
}

/**
 * Encrypts `plainText` block by block and concatenates the ciphertext blocks
 * (OPC 10000-6 §6.7.2.5.1). Conformance unit "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1":
 * MGF1 also uses SHA-1 and the label is empty. Key length limits
 * (MinAsymmetricKeyLength/MaxAsymmetricKeyLength, OPC 10000-6 §6.1, Table 49) must be
 * checked by the SecurityPolicy.
 *
 * The last block may be shorter, because legacy UserIdentityToken secrets should not be padded
 * (OPC 10000-4 §7.40.2.2). If a peer pads anyway, the code that decrypts the token must check
 * that the padding is zero. Empty plaintext yields one ciphertext block.
 *
 * @param publicKey - Key from {@link importRsaOaepSha1PublicKey}.
 * @param plainText - Data to encrypt, of any length.
 * @returns The concatenated ciphertext blocks.
 * @throws {TypeError} If the key is not an RSA-OAEP-SHA1 public key with usage 'encrypt'.
 * @throws {RangeError} If the key is too small to hold any plaintext.
 */
export async function encryptRsaOaepSha1(
  publicKey: CryptoKey,
  plainText: Uint8Array,
): Promise<Uint8Array> {
  assertRsaOaepSha1Key(publicKey, 'encrypt')

  return processBlocks(plainText, getRsaOaepSha1PlainTextBlockSize(publicKey), (block) =>
    crypto.subtle.encrypt(RSA_OAEP_SHA1_ALGORITHM, publicKey, block),
  )
}

/**
 * Decrypts concatenated ciphertext blocks. Conformance unit
 * "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1": MGF1 also uses SHA-1 and the label is
 * empty. Key length limits (MinAsymmetricKeyLength/MaxAsymmetricKeyLength,
 * OPC 10000-6 §6.1, Table 49) must be checked by the SecurityPolicy.
 *
 * @param privateKey - Key from {@link importRsaOaepSha1PrivateKey}.
 * @param cipherText - Non-empty multiple of the ciphertext block size.
 * @returns Exactly the concatenated plaintext.
 * @throws {TypeError} If the key is not an RSA-OAEP-SHA1 private key with usage 'decrypt'.
 * @throws {SecurityChecksFailedError} If the ciphertext cannot be decrypted.
 */
export async function decryptRsaOaepSha1(
  privateKey: CryptoKey,
  cipherText: Uint8Array,
): Promise<Uint8Array> {
  assertRsaOaepSha1Key(privateKey, 'decrypt')

  const blockSize = getRsaOaepSha1CipherTextBlockSize(privateKey)
  if (cipherText.length === 0 || cipherText.length % blockSize !== 0) {
    throw new SecurityChecksFailedError()
  }

  try {
    return await processBlocks(cipherText, blockSize, (block) =>
      crypto.subtle.decrypt(RSA_OAEP_SHA1_ALGORITHM, privateKey, block),
    )
  } catch {
    // The original error is dropped on purpose so that the reason is not disclosed.
    throw new SecurityChecksFailedError()
  }
}
