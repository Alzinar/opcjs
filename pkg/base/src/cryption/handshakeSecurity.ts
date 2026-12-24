import { concatBytes } from '../utils/bytes.js'

import { setMessageSize } from './chunkProtection.js'
import type { ChunkProtection } from './chunkProtection.js'
import { SecurityChecksFailedError } from './securityChecksFailedError.js'

/** Keys and algorithm for the signatures of both ends of a channel. */
export type HandshakeSignatures = {
  /** Length of the own signatures in bytes. */
  localLength: number
  sign: (data: Uint8Array) => Promise<Uint8Array>
  /** Length of the signatures of the peer in bytes. */
  remoteLength: number
  verify: (data: Uint8Array, signature: Uint8Array) => Promise<boolean>
}

/**
 * Security of the OpenSecureChannel messages of one channel, for SecurityPolicies with
 * SecureChannelEnhancements. The messages are signed but not encrypted (OPC 10000-6 §6.8.1 and
 * §6.9, Figure 13).
 *
 * The signature of the first response also covers the signature of the first request. It binds the
 * channel to this handshake, and is therefore used as ChannelThumbprint (OPC 10000-6 §6.7.5,
 * Figure 14). Every instance belongs to a single channel, because it remembers these signatures.
 */
export class HandshakeSecurity implements ChunkProtection {
  private requestSignature?: Uint8Array
  private responseSignature?: Uint8Array

  /** Signature of the first response; undefined until this message was sent or received. */
  get channelThumbprint(): Uint8Array | undefined {
    return this.responseSignature
  }

  getMaxPayloadLength(chunkSize: number, headerLength: number): number {
    return chunkSize - headerLength - this.signatures.localLength
  }

  async secure(headers: Uint8Array, payload: Uint8Array): Promise<Uint8Array> {
    const data = concatBytes(headers, payload)
    setMessageSize(data, data.length + this.signatures.localLength)
    const signature = await this.signatures.sign(this.bindToRequest(data))
    this.rememberSignature(signature)
    return concatBytes(data, signature)
  }

  async open(chunk: Uint8Array, headerLength: number): Promise<Uint8Array> {
    const signatureOffset = chunk.length - this.signatures.remoteLength
    if (signatureOffset < headerLength) {
      throw new SecurityChecksFailedError()
    }
    const signature = chunk.slice(signatureOffset)
    const data = this.bindToRequest(chunk.subarray(0, signatureOffset))
    if (!(await this.signatures.verify(data, signature))) {
      throw new SecurityChecksFailedError()
    }
    this.rememberSignature(signature)
    return chunk.subarray(headerLength, signatureOffset)
  }

  /** Appends the signature of the first request to the signed data of the first response. */
  private bindToRequest(data: Uint8Array): Uint8Array {
    const { requestSignature, responseSignature } = this
    return requestSignature && !responseSignature ? concatBytes(data, requestSignature) : data
  }

  /** The first message of a channel is the request, the second one the response. */
  private rememberSignature(signature: Uint8Array): void {
    if (!this.requestSignature) {
      this.requestSignature = signature
    } else {
      this.responseSignature ??= signature
    }
  }

  constructor(private readonly signatures: HandshakeSignatures) {}
}
