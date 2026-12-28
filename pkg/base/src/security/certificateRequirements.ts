import type { X509Certificate } from '@peculiar/x509'

import { parseCertificate } from '../certificates/certificateCrypto.js'
import { getCertificateKeyType } from '../certificates/certificateKeyType.js'
import type { CertificateKeyType } from '../certificates/certificateKeyType.js'

import { CertificatePolicyError } from './certificatePolicyError.js'

/** MinAsymmetricKeyLength and MaxAsymmetricKeyLength of all policies with RSA keys, in bits. */
const MIN_RSA_KEY_BITS = 2048
const MAX_RSA_KEY_BITS = 4096

/**
 * Signature algorithms that are allowed for certificates ("CertificateSignatureAlgorithm_…").
 *
 * The hash of an ECDSA signature depends on the curve of the issuer, which must be the same as the
 * one of the ApplicationInstanceCertificate.
 */
const CERTIFICATE_SIGNATURES: Record<CertificateKeyType, { name: string; hashes?: string[] }> = {
  rsa: { name: 'RSASSA-PKCS1-v1_5', hashes: ['SHA-256', 'SHA-384', 'SHA-512'] },
  nistP256: { name: 'ECDSA', hashes: ['SHA-256'] },
  nistP384: { name: 'ECDSA', hashes: ['SHA-384'] },
  curve25519: { name: 'Ed25519' },
}

/** Whether a DER-encoded certificate has a certain kind of key. */
export function hasKeyType(certificateDer: Uint8Array, keyType: CertificateKeyType): boolean {
  return getCertificateKeyType(parseCertificate(certificateDer)) === keyType
}

function checkRsaKeyLength(certificate: X509Certificate, policyName: string): void {
  const { modulusLength } = certificate.publicKey.algorithm as RsaHashedKeyAlgorithm
  if (modulusLength < MIN_RSA_KEY_BITS || modulusLength > MAX_RSA_KEY_BITS) {
    throw new CertificatePolicyError(
      `${policyName} requires an RSA key of ${MIN_RSA_KEY_BITS} to ${MAX_RSA_KEY_BITS} bits, ` +
        `the certificate has ${modulusLength} bits.`,
    )
  }
}

/**
 * Checks that a certificate meets the key and signature requirements of a SecurityPolicy
 * (OPC 10000-4 §6.1.3, step "Security Policy Check").
 *
 * @param policyName - Name for error messages.
 * @param requiredKeyType - Kind of key that the policy requires.
 * @throws {CertificatePolicyError} If it does not.
 */
export function checkCertificateRequirements(
  certificateDer: Uint8Array,
  policyName: string,
  requiredKeyType: CertificateKeyType,
): void {
  const certificate = parseCertificate(certificateDer)
  if (getCertificateKeyType(certificate) !== requiredKeyType) {
    throw new CertificatePolicyError(
      `${policyName} requires a certificate with a key of the type ${requiredKeyType}.`,
    )
  }
  if (requiredKeyType === 'rsa') {
    checkRsaKeyLength(certificate, policyName)
  }

  // Some algorithms, e.g. Ed25519, have no separate hash.
  const signature: { name: string; hash?: Algorithm } = certificate.signatureAlgorithm
  const allowed = CERTIFICATE_SIGNATURES[requiredKeyType]
  const hashName = signature.hash?.name ?? 'no hash'
  if (signature.name !== allowed.name || (allowed.hashes && !allowed.hashes.includes(hashName))) {
    throw new CertificatePolicyError(
      `${policyName} does not allow certificates signed with ${signature.name} and ${hashName}.`,
    )
  }
}
