import type { ChunkSecurity } from '../cryption/chunkSecurity.js'
import type { MessageSecurityModeEnum } from '../schema/enums.js'

import type { ApplicationIdentity } from './applicationIdentity.js'

/**
 * Symmetric algorithms of a SecurityPolicy with the lengths of their keys, in bytes. Used with
 * random keys to protect secrets (OPC 10000-4 §7.40.2.3).
 */
export type SymmetricAlgorithms = {
  readonly signingKeyLength: number
  readonly encryptingKeyLength: number
  readonly initializationVectorLength: number

  /** Length to which plaintext must be padded, or a multiple of it. */
  readonly blockSize: number
  readonly signatureLength: number

  /** Encrypts padded data with the SymmetricEncryptionAlgorithm. */
  encrypt(encryptingKey: Uint8Array, iv: Uint8Array, plainText: Uint8Array): Promise<Uint8Array>

  /** Signs data with the SymmetricSignatureAlgorithm. */
  sign(signingKey: Uint8Array, data: Uint8Array): Promise<Uint8Array>
}

/** Algorithms and parameters used together to secure a SecureChannel (OPC 10000-6 §6.1, Table 49). */
export type SecurityPolicy = {
  /** URI assigned to the SecurityPolicy. */
  readonly uri: string

  /** Relative strength, used for `EndpointDescription.securityLevel`; 0 means not recommended. */
  readonly securityLevel: number

  /** URI of the AsymmetricSignatureAlgorithm; empty if the policy does not sign. */
  readonly asymmetricSignatureUri: string

  /** URI of the AsymmetricEncryptionAlgorithm; empty if the policy does not encrypt. */
  readonly asymmetricEncryptionUri: string

  /** Symmetric algorithms; undefined if the policy does not encrypt. */
  readonly symmetricAlgorithms?: SymmetricAlgorithms

  /** Creates a random nonce with the SecureChannelNonceLength of the policy. */
  createNonce(): Uint8Array

  /** Whether `nonce` has the SecureChannelNonceLength of the policy. */
  isNonceValid(nonce: Uint8Array | null | undefined): boolean

  /**
   * Checks that a certificate meets the key and signature requirements of the policy
   * (OPC 10000-4 §6.1.3, step "Security Policy Check").
   *
   * @throws {CertificatePolicyError} If it does not.
   */
  checkCertificate(certificate: Uint8Array): void

  /** Creates the security of OpenSecureChannel messages. They are always signed and encrypted. */
  createAsymmetricSecurity(
    local: ApplicationIdentity,
    remoteCertificate: Uint8Array,
  ): Promise<ChunkSecurity>

  /** Derives the keys of a SecurityToken from the exchanged nonces (OPC 10000-6 §6.7.6). */
  createSymmetricSecurity(
    mode: MessageSecurityModeEnum,
    localNonce: Uint8Array,
    remoteNonce: Uint8Array,
  ): Promise<ChunkSecurity>

  /** Signs data with the AsymmetricSignatureAlgorithm. */
  sign(local: ApplicationIdentity, data: Uint8Array): Promise<Uint8Array>

  /** Verifies a signature created by {@link sign} of the owner of `certificate`. */
  verify(certificate: Uint8Array, data: Uint8Array, signature: Uint8Array): Promise<boolean>

  /** Encrypts data with the AsymmetricEncryptionAlgorithm for the owner of `certificate`. */
  encrypt(certificate: Uint8Array, plainText: Uint8Array): Promise<Uint8Array>
}
