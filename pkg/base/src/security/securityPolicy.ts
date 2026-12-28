import type { CertificateKeyType } from '../certificates/certificateKeyType.js'
import type { ChunkProtection } from '../cryption/chunkProtection.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import type { EphemeralKeyAlgorithms } from './ephemeralKeyAgreement.js'
import type { ChannelRole, KeyAgreement } from './keyAgreement.js'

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

  /** Reverts {@link encrypt} and leaves the padding in place. */
  decrypt(encryptingKey: Uint8Array, iv: Uint8Array, cipherText: Uint8Array): Promise<Uint8Array>

  /** Signs data with the SymmetricSignatureAlgorithm. */
  sign(signingKey: Uint8Array, data: Uint8Array): Promise<Uint8Array>

  /** Verifies a signature created by {@link sign}. */
  verify(signingKey: Uint8Array, data: Uint8Array, signature: Uint8Array): Promise<boolean>
}

/** Additions of the SecurityPolicies with SecureChannelEnhancements = TRUE. */
export type SecureChannelEnhancements = EphemeralKeyAlgorithms & {
  /** Hash of the CertificateThumbprintAlgorithm, used in signatures (OPC 10000-4 §6.1.8). */
  readonly certificateThumbprintHash: 'SHA-256' | 'SHA-384'
}

/** Algorithms and parameters used together to secure a SecureChannel (OPC 10000-6 §6.1, Table 49). */
export type SecurityPolicy = {
  /** URI assigned to the SecurityPolicy. */
  readonly uri: string

  /** Relative strength, used for `EndpointDescription.securityLevel`; 0 means not recommended. */
  readonly securityLevel: number

  /** Kind of key the certificates must have; undefined if the policy needs no certificates. */
  readonly certificateKeyType?: CertificateKeyType

  /** URI of the AsymmetricSignatureAlgorithm; empty if the policy defines none. */
  readonly asymmetricSignatureUri: string

  /** URI of the AsymmetricEncryptionAlgorithm; empty if the policy does not encrypt with it. */
  readonly asymmetricEncryptionUri: string

  /**
   * Symmetric algorithms of a policy that encrypts secrets for the owner of a certificate;
   * undefined for None and policies with {@link enhancements}, which use ephemeral keys instead.
   */
  readonly symmetricAlgorithms?: SymmetricAlgorithms

  /** Undefined for policies with SecureChannelEnhancements = FALSE. */
  readonly enhancements?: SecureChannelEnhancements

  /** Whether SequenceNumbers follow the rules of LegacySequenceNumbers (OPC 10000-6 §6.7.2.4). */
  readonly hasLegacySequenceNumbers: boolean

  /** Whether `nonce` has the SecureChannelNonceLength of the policy. */
  isNonceValid(nonce: Uint8Array | null | undefined): boolean

  /**
   * Checks that a certificate meets the key and signature requirements of the policy
   * (OPC 10000-4 §6.1.3, step "Security Policy Check").
   *
   * @throws {CertificatePolicyError} If it does not.
   */
  checkCertificate(certificate: Uint8Array): void

  /** Whether the certificate of `identity` has the required kind of key, in all forms it is used. */
  isIdentityUsable(identity: ApplicationIdentity): boolean

  /**
   * Creates the security of the OpenSecureChannel messages of one channel. They are always signed,
   * and also encrypted if the policy has an AsymmetricEncryptionAlgorithm.
   */
  createAsymmetricSecurity(
    local: ApplicationIdentity,
    remoteCertificate: Uint8Array,
  ): Promise<ChunkProtection>

  /** Creates what negotiates the keys of the SecurityTokens of one channel. */
  createKeyAgreement(role: ChannelRole): KeyAgreement

  /** Length of the signatures of {@link sign}, in bytes. */
  getSignatureLength(local: ApplicationIdentity): number

  /** Length of the signatures of the owner of `certificate`, in bytes. */
  getRemoteSignatureLength(certificate: Uint8Array): Promise<number>

  /** Signs data with the AsymmetricSignatureAlgorithm. */
  sign(local: ApplicationIdentity, data: Uint8Array): Promise<Uint8Array>

  /** Verifies a signature created by {@link sign} of the owner of `certificate`. */
  verify(certificate: Uint8Array, data: Uint8Array, signature: Uint8Array): Promise<boolean>

  /**
   * Encrypts data with the AsymmetricEncryptionAlgorithm for the owner of `certificate`.
   *
   * @throws If the policy has certificates, but no such algorithm.
   */
  encrypt(certificate: Uint8Array, plainText: Uint8Array): Promise<Uint8Array>

  /**
   * Decrypts data that was created by {@link encrypt} for the certificate of `local`.
   *
   * @throws {SecurityChecksFailedError} If the data cannot be decrypted.
   * @throws If the policy has certificates, but no such algorithm.
   */
  decrypt(local: ApplicationIdentity, cipherText: Uint8Array): Promise<Uint8Array>
}
