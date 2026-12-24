/**
 * RSA-OAEP asymmetric encryption on top of WebCrypto (`crypto.subtle`), so it runs in browsers and
 * Node alike. Conformance units "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1" and
 * "AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA2-256".
 *
 * MGF1 uses the same hash as OAEP itself, and the OAEP label is empty.
 *
 * MinAsymmetricKeyLength and MaxAsymmetricKeyLength are SecurityPolicy parameters
 * (OPC 10000-6 §6.1, Table 49). The policy must check them, this module does not.
 */
import { parseCertificate } from '../certificates/certificateCrypto.js'

import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/** RSA-OAEP with one specific hash. */
export type RsaOaep = {
  /** Algorithm URI. */
  readonly uri: string

  /**
   * Imports the public key of a DER-encoded certificate for {@link encrypt}. The keys of a
   * certificate store cannot be used for that, because WebCrypto binds a key to one algorithm.
   *
   * @throws If the bytes are not a certificate or its key is not an RSA key.
   */
  importPublicKey(certificateDer: Uint8Array): Promise<CryptoKey>

  /**
   * Imports a PKCS#8 DER-encoded private key for {@link decrypt}. The result is not extractable.
   *
   * @throws If the bytes are not an RSA private key.
   */
  importPrivateKey(pkcs8Der: Uint8Array): Promise<CryptoKey>

  /**
   * Size in bytes of one ciphertext block, which is the length k of the RSA modulus.
   *
   * @throws {TypeError} If the key belongs to another algorithm.
   */
  getCipherTextBlockSize(key: CryptoKey): number

  /**
   * Maximum number of plaintext bytes in one block: k - 2 * hLen - 2 (RFC 3447 §7.1.1).
   *
   * @throws {TypeError} If the key belongs to another algorithm.
   * @throws {RangeError} If the key is too small to hold any plaintext.
   */
  getPlainTextBlockSize(key: CryptoKey): number

  /**
   * Encrypts `plainText` block by block and concatenates the ciphertext blocks
   * (OPC 10000-6 §6.7.2.5.1).
   *
   * The last block may be shorter, because legacy UserIdentityToken secrets should not be padded
   * (OPC 10000-4 §7.40.2.2). If a peer pads anyway, the code that decrypts the token must check
   * that the padding is zero. Empty plaintext yields one ciphertext block.
   *
   * @throws {TypeError} If the key is not a public key of this algorithm.
   * @throws {RangeError} If the key is too small to hold any plaintext.
   */
  encrypt(publicKey: CryptoKey, plainText: Uint8Array): Promise<Uint8Array>

  /**
   * Decrypts concatenated ciphertext blocks and returns exactly the concatenated plaintext.
   *
   * @throws {TypeError} If the key is not a private key of this algorithm.
   * @throws {SecurityChecksFailedError} If the ciphertext cannot be decrypted, is empty, or is
   *   not a multiple of the block size.
   */
  decrypt(privateKey: CryptoKey, cipherText: Uint8Array): Promise<Uint8Array>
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

function createRsaOaep(uri: string, hash: string, digestLength: number): RsaOaep {
  const algorithm = { name: 'RSA-OAEP', hash }

  // WebCrypto takes the hash from the key, so a key imported for another hash would silently
  // produce the wrong algorithm.
  const assertKey = (key: CryptoKey, usage?: 'encrypt' | 'decrypt'): void => {
    const { name, hash: keyHash } = key.algorithm as Partial<RsaHashedKeyAlgorithm>
    if (name !== algorithm.name || keyHash?.name !== hash) {
      throw new TypeError(
        `Expected an RSA-OAEP key with hash ${hash}, got ${name} with hash ${keyHash?.name ?? 'none'}.`,
      )
    }
    // Also tells public and private keys apart: only a public RSA-OAEP key can have the usage
    // 'encrypt' and only a private one 'decrypt'.
    if (usage && !key.usages.includes(usage)) {
      throw new TypeError(`Expected a key with usage '${usage}', got a ${key.type} key without it.`)
    }
  }

  const getCipherTextBlockSize = (key: CryptoKey): number => {
    assertKey(key)
    return Math.ceil((key.algorithm as RsaHashedKeyAlgorithm).modulusLength / 8)
  }

  const getPlainTextBlockSize = (key: CryptoKey): number => {
    const blockSize = getCipherTextBlockSize(key) - 2 * digestLength - 2
    // The key may come from a peer certificate; a block size below 1 would never consume input.
    if (blockSize < 1) {
      throw new RangeError(`RSA key is too small for RSA-OAEP with ${hash}.`)
    }
    return blockSize
  }

  return {
    uri,
    getCipherTextBlockSize,
    getPlainTextBlockSize,

    importPublicKey: async (certificateDer) =>
      crypto.subtle.importKey(
        'spki',
        parseCertificate(certificateDer).publicKey.rawData,
        algorithm,
        true,
        ['encrypt'],
      ),

    importPrivateKey: async (pkcs8Der) =>
      crypto.subtle.importKey('pkcs8', pkcs8Der as Uint8Array<ArrayBuffer>, algorithm, false, [
        'decrypt',
      ]),

    encrypt: async (publicKey, plainText) => {
      assertKey(publicKey, 'encrypt')
      return processBlocks(plainText, getPlainTextBlockSize(publicKey), (block) =>
        crypto.subtle.encrypt(algorithm, publicKey, block),
      )
    },

    decrypt: async (privateKey, cipherText) => {
      assertKey(privateKey, 'decrypt')
      const blockSize = getCipherTextBlockSize(privateKey)
      if (cipherText.length === 0 || cipherText.length % blockSize !== 0) {
        throw new SecurityChecksFailedError()
      }
      try {
        return await processBlocks(cipherText, blockSize, (block) =>
          crypto.subtle.decrypt(algorithm, privateKey, block),
        )
      } catch {
        // The original error is dropped on purpose so that the reason is not disclosed.
        throw new SecurityChecksFailedError()
      }
    },
  }
}

/**
 * RSA-OAEP with SHA-1.
 *
 * NOTE: The conformance unit does not recommend this algorithm, because SHA-1 is broken, although
 * no exploit of it within OAEP is known. Use it only for the SecurityPolicies that require it.
 */
export const rsaOaepSha1 = createRsaOaep(
  'http://www.w3.org/2001/04/xmlenc#rsa-oaep',
  'SHA-1',
  20,
)

/** RSA-OAEP with SHA2-256. */
export const rsaOaepSha256 = createRsaOaep(
  'http://opcfoundation.org/UA/security/rsa-oaep-sha2-256',
  'SHA-256',
  32,
)
