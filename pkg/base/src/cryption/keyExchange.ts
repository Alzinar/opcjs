import { StatusCode } from '../types/statusCode.js'

/** Key pair that is used for a single key exchange (OPC 10000-6 §6.8.1 and §6.9). */
export type EphemeralKeyPair = {
  /** Public key in the encoding that is transmitted as nonce or in an EphemeralKeyType. */
  readonly publicKey: Uint8Array

  /**
   * Calculates the secret shared with the owner of `remotePublicKey`.
   *
   * @throws {InvalidPublicKeyError} If the received key is not a valid public key.
   */
  deriveSharedSecret(remotePublicKey: Uint8Array): Promise<Uint8Array>
}

/** Algorithm to negotiate a shared secret. Conformance units "EphemeralKeyAlgorithm_…". */
export type KeyExchangeAlgorithm = {
  /** Length of an encoded public key, which is the SecureChannelNonceLength, in bytes. */
  readonly publicKeyLength: number

  /** Creates a new key pair. Every key exchange needs a new one. */
  generateKeyPair(): Promise<EphemeralKeyPair>
}

/** Raised when the ephemeral public key received from the peer cannot be used. */
export class InvalidPublicKeyError extends Error {
  readonly statusCode = StatusCode.BadNonceInvalid

  constructor() {
    super('The ephemeral public key of the peer is invalid.')
    this.name = 'InvalidPublicKeyError'
  }
}
