import { concatBytes } from '../utils/bytes.js'

import { AES_GCM_TAG_LENGTH } from './aesGcmKey.js'
import type { AesGcmKey } from './aesGcmKey.js'
import { setMessageSize } from './chunkProtection.js'
import type { ChunkPosition, ChunkProtection } from './chunkProtection.js'
import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/**
 * Security with AuthenticatedEncryption (OPC 10000-6 §6.7.2.5.2, Figure 12). There is no padding,
 * and the authentication tag takes the place of the signature.
 *
 * In mode SignAndEncrypt, the payload is encrypted and the headers are authenticated. In mode Sign,
 * everything is only authenticated.
 */
export class AuthenticatedChunkSecurity implements ChunkProtection {
  getMaxPayloadLength(chunkSize: number, headerLength: number): number {
    return chunkSize - headerLength - AES_GCM_TAG_LENGTH
  }

  async secure(
    headers: Uint8Array,
    payload: Uint8Array,
    position: ChunkPosition,
  ): Promise<Uint8Array> {
    const data = concatBytes(headers, payload)
    setMessageSize(data, data.length + AES_GCM_TAG_LENGTH)
    const { additionalData, secret } = this.split(data, headers.length)
    return concatBytes(additionalData, await this.outgoing.seal(additionalData, secret, position))
  }

  async open(
    chunk: Uint8Array,
    headerLength: number,
    position: ChunkPosition,
  ): Promise<Uint8Array> {
    const tagOffset = chunk.length - AES_GCM_TAG_LENGTH
    if (tagOffset < headerLength) {
      throw new SecurityChecksFailedError()
    }
    const { additionalData, secret } = this.split(chunk.subarray(0, tagOffset), headerLength)
    const sealed = concatBytes(secret, chunk.subarray(tagOffset))
    const opened = await this.incoming.open(additionalData, sealed, position)
    return this.isEncrypted ? opened : chunk.subarray(headerLength, tagOffset)
  }

  /** Separates what is only authenticated from what is encrypted as well. */
  private split(
    data: Uint8Array,
    headerLength: number,
  ): { additionalData: Uint8Array; secret: Uint8Array } {
    const secretOffset = this.isEncrypted ? headerLength : data.length
    return { additionalData: data.subarray(0, secretOffset), secret: data.subarray(secretOffset) }
  }

  constructor(
    private readonly outgoing: AesGcmKey,
    private readonly incoming: AesGcmKey,
    private readonly isEncrypted: boolean,
  ) {}
}
