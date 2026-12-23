import { areBytesEqual, concatBytes } from '../utils/bytes.js'

import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/** Offset of the MessageSize field in the message header (OPC 10000-6 §6.7.2.2). */
const MESSAGE_SIZE_OFFSET = 4

/** Largest PaddingSize that fits into the single PaddingSize byte. */
const MAX_SINGLE_BYTE_PADDING = 0xff

/** Block sizes of an encryption algorithm in bytes, for one specific key. */
export type CipherBlockSizes = {
  plainTextBlockSize: number
  cipherTextBlockSize: number
  /** Whether the footer has an ExtraPaddingSize byte: only for keys larger than 2048 bits. */
  hasExtraPaddingSize: boolean
}

/** Keys and algorithms applied to outgoing chunks. */
export type OutgoingChunkSecurity = {
  signatureLength: number
  sign: (data: Uint8Array) => Promise<Uint8Array>
  /** Absent when messages are only signed. */
  encryption?: CipherBlockSizes & { encrypt: (plainText: Uint8Array) => Promise<Uint8Array> }
}

/** Keys and algorithms applied to incoming chunks. */
export type IncomingChunkSecurity = {
  signatureLength: number
  verify: (data: Uint8Array, signature: Uint8Array) => Promise<boolean>
  /** Absent when messages are only signed. */
  encryption?: CipherBlockSizes & { decrypt: (cipherText: Uint8Array) => Promise<Uint8Array> }
}

/**
 * Applies security to MessageChunks and removes it again (OPC 10000-6 §6.7.2.1, Figure 11).
 *
 * A chunk consists of clear-text headers, followed by the payload (sequence header and body),
 * the padding and the signature. The signature covers everything before it; everything after
 * the headers is encrypted. Without algorithms, chunks pass unchanged (SecurityMode None).
 */
export class ChunkSecurity {
  /** Security of a channel with SecurityMode None. */
  static readonly none = new ChunkSecurity()

  /** Largest payload that fits into a chunk of `chunkSize` bytes with `headerLength` header bytes. */
  getMaxPayloadLength(chunkSize: number, headerLength: number): number {
    const available = chunkSize - headerLength
    if (!this.outgoing) {
      return available
    }
    const { encryption, signatureLength } = this.outgoing
    if (!encryption) {
      return available - signatureLength
    }
    const blockCount = Math.floor(available / encryption.cipherTextBlockSize)
    return (
      blockCount * encryption.plainTextBlockSize - signatureLength - getPaddingSizeLength(encryption)
    )
  }

  /**
   * Builds the secured chunk.
   *
   * @param headers - Message and security header. The MessageSize field is filled in here.
   * @param payload - Sequence header and body.
   */
  async secure(headers: Uint8Array, payload: Uint8Array): Promise<Uint8Array> {
    const { signatureLength = 0, encryption } = this.outgoing ?? {}
    const footer = encryption
      ? createPadding(payload.length + signatureLength, encryption)
      : new Uint8Array(0)
    const securedLength = payload.length + footer.length + signatureLength
    const encryptedLength = encryption
      ? (securedLength / encryption.plainTextBlockSize) * encryption.cipherTextBlockSize
      : securedLength

    const signedData = concatBytes(headers, payload, footer)
    // The size must be final before signing, because the signature covers the headers.
    new DataView(signedData.buffer).setUint32(
      MESSAGE_SIZE_OFFSET,
      headers.length + encryptedLength,
      true,
    )
    if (!this.outgoing) {
      return signedData
    }

    const chunk = concatBytes(signedData, await this.outgoing.sign(signedData))
    if (!encryption) {
      return chunk
    }
    return concatBytes(
      chunk.subarray(0, headers.length),
      await encryption.encrypt(chunk.subarray(headers.length)),
    )
  }

  /**
   * Decrypts and verifies a received chunk.
   *
   * @param chunk - The complete chunk.
   * @param headerLength - Length of the message and security header.
   * @returns The payload: sequence header and body.
   * @throws {SecurityChecksFailedError} If the chunk was not secured with the expected keys.
   */
  async open(chunk: Uint8Array, headerLength: number): Promise<Uint8Array> {
    if (!this.incoming) {
      return chunk.subarray(headerLength)
    }
    const { signatureLength, encryption, verify } = this.incoming
    const received = chunk.subarray(headerLength)
    const secured = encryption ? await encryption.decrypt(received) : received
    if (secured.length < signatureLength) {
      throw new SecurityChecksFailedError()
    }

    const signedPart = secured.subarray(0, secured.length - signatureLength)
    const signature = secured.subarray(secured.length - signatureLength)
    if (!(await verify(concatBytes(chunk.subarray(0, headerLength), signedPart), signature))) {
      throw new SecurityChecksFailedError()
    }
    // The padding is only looked at once the signature is known to be valid, so it cannot be
    // used as a padding oracle.
    return encryption ? removePadding(signedPart, encryption) : signedPart
  }

  constructor(
    private readonly outgoing?: OutgoingChunkSecurity,
    private readonly incoming?: IncomingChunkSecurity,
  ) {}
}

function getPaddingSizeLength({ hasExtraPaddingSize }: CipherBlockSizes): number {
  return hasExtraPaddingSize ? 2 : 1
}

/**
 * Creates PaddingSize, Padding and ExtraPaddingSize (OPC 10000-6 §6.7.2.5.1, Table 61).
 *
 * NOTE: If no padding is needed, the formula in the specification yields a whole block of
 * padding, while the text demands a PaddingSize of 0 for full chunks. 0 is used in both cases,
 * as the extra block would exceed the chunk size; receivers have to accept either.
 */
function createPadding(unpaddedLength: number, blockSizes: CipherBlockSizes): Uint8Array {
  const { plainTextBlockSize } = blockSizes
  const sizeFieldsLength = getPaddingSizeLength(blockSizes)
  const remainder = (unpaddedLength + sizeFieldsLength) % plainTextBlockSize
  const paddingSize = remainder === 0 ? 0 : plainTextBlockSize - remainder

  const padding = new Uint8Array(paddingSize + sizeFieldsLength).fill(paddingSize & 0xff)
  if (blockSizes.hasExtraPaddingSize) {
    padding[padding.length - 1] = paddingSize >> 8
  } else if (paddingSize > MAX_SINGLE_BYTE_PADDING) {
    throw new RangeError('The padding does not fit into a single PaddingSize byte.')
  }
  return padding
}

function removePadding(data: Uint8Array, blockSizes: CipherBlockSizes): Uint8Array {
  const sizeFieldsLength = getPaddingSizeLength(blockSizes)
  if (data.length < sizeFieldsLength) {
    throw new SecurityChecksFailedError()
  }
  // Every padding byte equals the low byte of PaddingSize, and so does the PaddingSize field.
  const lowByte = data[data.length - sizeFieldsLength] ?? 0
  const highByte = blockSizes.hasExtraPaddingSize ? (data[data.length - 1] ?? 0) : 0
  const paddingSize = highByte * 256 + lowByte
  const payloadLength = data.length - paddingSize - sizeFieldsLength
  if (payloadLength < 0) {
    throw new SecurityChecksFailedError()
  }
  const padding = data.subarray(payloadLength, payloadLength + paddingSize + 1)
  if (!areBytesEqual(padding, new Uint8Array(paddingSize + 1).fill(lowByte))) {
    throw new SecurityChecksFailedError()
  }
  return data.subarray(0, payloadLength)
}
