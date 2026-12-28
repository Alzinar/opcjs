import type { X509Certificate } from '@peculiar/x509'

/**
 * Kind of the key of an ApplicationInstanceCertificate. Every SecurityPolicy requires one of them
 * (conformance units "CertificateKeyAlgorithm_…"), so an application that supports policies with
 * RSA and with elliptic curves needs several certificates (OPC 10000-6 §6.8.1).
 */
export type CertificateKeyType = 'rsa' | 'nistP256' | 'nistP384' | 'curve25519'

/** All kinds of keys. */
export const CERTIFICATE_KEY_TYPES: readonly CertificateKeyType[] = [
  'rsa',
  'nistP256',
  'nistP384',
  'curve25519',
]

/** Returns the kind of the key of a certificate, or `undefined` if no SecurityPolicy uses it. */
export function getCertificateKeyType(
  certificate: X509Certificate,
): CertificateKeyType | undefined {
  const { name, namedCurve } = certificate.publicKey.algorithm as Partial<EcKeyAlgorithm>
  if (name?.startsWith('RSA')) {
    return 'rsa'
  }
  if (name === 'Ed25519') {
    return 'curve25519'
  }
  switch (namedCurve) {
    case 'P-256':
      return 'nistP256'
    case 'P-384':
      return 'nistP384'
    default:
      return undefined
  }
}
