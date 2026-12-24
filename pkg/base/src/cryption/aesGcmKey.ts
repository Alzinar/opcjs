import type { ChunkPosition } from './chunkProtection.js'
import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/** Length of the InitializationVector in bytes. */
export const AES_GCM_IV_LENGTH = 12

/** Length of the authentication tag in bytes. */
export const AES_GCM_TAG_LENGTH = 16

/**
 * AES-GCM key with its InitializationVector. Conformance units
 * "SymmetricEncryptionAlgorithm_AES128-GCM", "SymmetricEncryptionAlgorithm_AES256-GCM" and the
 * corresponding "SymmetricSignatureAlgorithm_…".
 *
 * AES-GCM is only secure if a key is never used twice with the same InitializationVector, so
 * every use needs another {@link ChunkPosition}.
 */
export class AesGcmKey {
  /** Imports raw key data. The length of `rawKey` selects AES-128 or AES-256. */
  static async import(rawKey: Uint8Array, initializationVector: Uint8Array): Promise<AesGcmKey> {
    const key = await crypto.subtle.importKey(
      'raw',
      rawKey as Uint8Array<ArrayBuffer>,
      'AES-GCM',
      false,
      ['encrypt', 'decrypt'],
    )
    return new AesGcmKey(key, initializationVector)
  }

  /**
   * Encrypts and authenticates `plainText`, and authenticates `additionalData`.
   *
   * @returns The ciphertext followed by the authentication tag.
   */
  async seal(
    additionalData: Uint8Array,
    plainText: Uint8Array,
    position: ChunkPosition,
  ): Promise<Uint8Array> {
    return new Uint8Array(
      await crypto.subtle.encrypt(
        this.createParameters(additionalData, position),
        this.key,
        plainText as Uint8Array<ArrayBuffer>,
      ),
    )
  }

  /**
   * Reverts {@link seal}.
   *
   * @throws {SecurityChecksFailedError} If any of the data was changed.
   */
  async open(
    additionalData: Uint8Array,
    sealed: Uint8Array,
    position: ChunkPosition,
  ): Promise<Uint8Array> {
    try {
      return new Uint8Array(
        await crypto.subtle.decrypt(
          this.createParameters(additionalData, position),
          this.key,
          sealed as Uint8Array<ArrayBuffer>,
        ),
      )
    } catch {
      throw new SecurityChecksFailedError()
    }
  }

  private createParameters(
    additionalData: Uint8Array,
    { tokenId, lastSequenceNumber }: ChunkPosition,
  ): AesGcmParams {
    // The first 8 bytes are combined with the mask of OPC 10000-6 §6.8.1, Table 69.
    const iv = this.initializationVector.slice()
    const view = new DataView(iv.buffer)
    view.setUint32(0, view.getUint32(0, true) ^ tokenId, true)
    view.setUint32(4, view.getUint32(4, true) ^ lastSequenceNumber, true)
    return {
      name: 'AES-GCM',
      iv: iv as Uint8Array<ArrayBuffer>,
      additionalData: additionalData as Uint8Array<ArrayBuffer>,
      tagLength: AES_GCM_TAG_LENGTH * 8,
    }
  }

  private constructor(
    private readonly key: CryptoKey,
    private readonly initializationVector: Uint8Array,
  ) {}
}
