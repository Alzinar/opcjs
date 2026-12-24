/**
 * Position of a MessageChunk within its SecureChannel. It makes the InitializationVector of every
 * chunk unique when AuthenticatedEncryption is used (OPC 10000-6 §6.8.1, Table 69).
 */
export type ChunkPosition = {
  /** TokenId in the security header of the chunk. */
  tokenId: number
  /** SequenceNumber of the previous chunk sent in the same direction; 0 if there is none. */
  lastSequenceNumber: number
}

/** Applies security to MessageChunks and removes it again (OPC 10000-6 §6.7.2.1). */
export type ChunkProtection = {
  /** Largest payload that fits into a chunk of `chunkSize` bytes with `headerLength` header bytes. */
  getMaxPayloadLength(chunkSize: number, headerLength: number): number

  /**
   * Builds the secured chunk.
   *
   * @param headers - Message and security header. The MessageSize field is filled in here.
   * @param payload - Sequence header and body.
   */
  secure(headers: Uint8Array, payload: Uint8Array, position: ChunkPosition): Promise<Uint8Array>

  /**
   * Decrypts and verifies a received chunk.
   *
   * @param chunk - The complete chunk.
   * @param headerLength - Length of the message and security header.
   * @returns The payload: sequence header and body.
   * @throws {SecurityChecksFailedError} If the chunk was not secured with the expected keys.
   */
  open(chunk: Uint8Array, headerLength: number, position: ChunkPosition): Promise<Uint8Array>
}

/** Offset of the MessageSize field in the message header (OPC 10000-6 §6.7.2.2). */
const MESSAGE_SIZE_OFFSET = 4

/** Writes the final size of a chunk into its headers, which must happen before they are signed. */
export function setMessageSize(headers: Uint8Array, size: number): void {
  new DataView(headers.buffer, headers.byteOffset).setUint32(MESSAGE_SIZE_OFFSET, size, true)
}
