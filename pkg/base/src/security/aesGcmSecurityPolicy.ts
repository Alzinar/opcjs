import type { CertificateKeyType } from '../certificates/certificateKeyType.js'
import { HandshakeSecurity } from '../cryption/handshakeSecurity.js'
import type { SignatureAlgorithm } from '../cryption/signatureAlgorithms.js'

import { checkCertificateRequirements, hasKeyType } from './certificateRequirements.js'
import { EphemeralKeyAgreement } from './ephemeralKeyAgreement.js'
import type { SecureChannelEnhancements, SecurityPolicy } from './securityPolicy.js'
import { getSecurityPolicyName } from './securityPolicyName.js'

/** What distinguishes the SecurityPolicies with ephemeral keys and AES-GCM. */
export type AesGcmSecurityPolicyParameters = SecureChannelEnhancements & {
  uri: string
  securityLevel: number
  /** CertificateKeyAlgorithm. */
  certificateKeyType: CertificateKeyType
  /** AsymmetricSignatureAlgorithm. */
  signature: SignatureAlgorithm
}

/**
 * Creates a SecurityPolicy with SecureChannelEnhancements = TRUE and LegacySequenceNumbers = FALSE
 * that negotiates keys with ephemeral keys and uses AuthenticatedEncryption (OPC 10000-6 §6.8.1
 * and §6.9). Certificates are only used for signatures.
 */
export function createAesGcmSecurityPolicy(
  parameters: AesGcmSecurityPolicyParameters,
): SecurityPolicy {
  const { uri, certificateKeyType, signature, keyExchange } = parameters
  const name = getSecurityPolicyName(uri)

  return {
    uri,
    securityLevel: parameters.securityLevel,
    certificateKeyType,
    asymmetricSignatureUri: signature.uri,
    asymmetricEncryptionUri: '',
    enhancements: {
      keyExchange,
      keyDerivationHash: parameters.keyDerivationHash,
      encryptionKeyLength: parameters.encryptionKeyLength,
      certificateThumbprintHash: parameters.certificateThumbprintHash,
    },
    hasLegacySequenceNumbers: false,
    isNonceValid: (nonce) => nonce?.length === keyExchange.publicKeyLength,
    checkCertificate: (certificate) => {
      checkCertificateRequirements(certificate, name, certificateKeyType)
    },
    isIdentityUsable: (identity) => hasKeyType(identity.certificate, certificateKeyType),

    createAsymmetricSecurity: async (local, remoteCertificate) => {
      const verificationKey = await signature.importPublicKey(remoteCertificate)
      return new HandshakeSecurity({
        localLength: signature.getSignatureLength(local.signingKey),
        sign: (data) => signature.sign(local.signingKey, data),
        remoteLength: signature.getSignatureLength(verificationKey),
        verify: (data, received) => signature.verify(verificationKey, data, received),
      })
    },
    createKeyAgreement: (role) => new EphemeralKeyAgreement(role, parameters),

    getSignatureLength: (local) => signature.getSignatureLength(local.signingKey),
    getRemoteSignatureLength: async (certificate) =>
      signature.getSignatureLength(await signature.importPublicKey(certificate)),
    sign: (local, data) => signature.sign(local.signingKey, data),
    verify: async (certificate, data, received) =>
      signature.verify(await signature.importPublicKey(certificate), data, received),
    encrypt: () => Promise.reject(new Error(`${name} does not encrypt with certificates.`)),
    decrypt: () => Promise.reject(new Error(`${name} does not encrypt with certificates.`)),
  }
}
