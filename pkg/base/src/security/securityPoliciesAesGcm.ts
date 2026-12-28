import { AES128_KEY_LENGTH, AES256_KEY_LENGTH } from '../cryption/aesCbc.js'
import { ecdhP256, ecdhP384, x25519 } from '../cryption/ecdh.js'
import { ffdhe3072 } from '../cryption/ffdhe3072.js'
import {
  ecdsaP256Sha256,
  ecdsaP384Sha384,
  ed25519,
  rsaPkcs15Sha256,
} from '../cryption/signatureAlgorithms.js'

import { createAesGcmSecurityPolicy } from './aesGcmSecurityPolicy.js'

/** URI of SecurityPolicy RSA_DH_AesGcm. */
export const SECURITY_POLICY_RSA_DH_AESGCM_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#RSA_DH_AesGcm'

/** URI of SecurityPolicy ECC_nistP256_AesGcm. */
export const SECURITY_POLICY_ECC_NISTP256_AESGCM_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP256_AesGcm'

/** URI of SecurityPolicy ECC_nistP384_AesGcm. */
export const SECURITY_POLICY_ECC_NISTP384_AESGCM_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#ECC_nistP384_AesGcm'

/** URI of SecurityPolicy ECC_curve25519_AesGcm. */
export const SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#ECC_curve25519_AesGcm'

/**
 * SecurityPolicy RSA_DH_AesGcm (https://profiles.opcfoundation.org/profile/2290).
 *
 * The profile also names RSA-OAEP-SHA2-256, but OpenSecureChannel messages are only signed
 * (OPC 10000-6 §6.9). It allows three groups, of which OPC 10000-6 §6.9, Table 72 defines
 * ffdhe3072.
 */
export const securityPolicyRsaDhAesGcm = createAesGcmSecurityPolicy({
  uri: SECURITY_POLICY_RSA_DH_AESGCM_URI,
  securityLevel: 4,
  certificateKeyType: 'rsa',
  signature: rsaPkcs15Sha256,
  keyExchange: ffdhe3072,
  keyDerivationHash: 'SHA-256',
  encryptionKeyLength: AES128_KEY_LENGTH,
  certificateThumbprintHash: 'SHA-256',
})

/** SecurityPolicy ECC_curve25519_AesGcm (https://profiles.opcfoundation.org/profile/2287). */
export const securityPolicyEccCurve25519AesGcm = createAesGcmSecurityPolicy({
  uri: SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
  securityLevel: 5,
  certificateKeyType: 'curve25519',
  signature: ed25519,
  keyExchange: x25519,
  keyDerivationHash: 'SHA-256',
  encryptionKeyLength: AES128_KEY_LENGTH,
  certificateThumbprintHash: 'SHA-256',
})

/** SecurityPolicy ECC_nistP256_AesGcm (https://profiles.opcfoundation.org/profile/2324). */
export const securityPolicyEccNistP256AesGcm = createAesGcmSecurityPolicy({
  uri: SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  securityLevel: 6,
  certificateKeyType: 'nistP256',
  signature: ecdsaP256Sha256,
  keyExchange: ecdhP256,
  keyDerivationHash: 'SHA-256',
  encryptionKeyLength: AES128_KEY_LENGTH,
  certificateThumbprintHash: 'SHA-256',
})

/** SecurityPolicy ECC_nistP384_AesGcm (https://profiles.opcfoundation.org/profile/2285). */
export const securityPolicyEccNistP384AesGcm = createAesGcmSecurityPolicy({
  uri: SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  securityLevel: 7,
  certificateKeyType: 'nistP384',
  signature: ecdsaP384Sha384,
  keyExchange: ecdhP384,
  keyDerivationHash: 'SHA-384',
  encryptionKeyLength: AES256_KEY_LENGTH,
  certificateThumbprintHash: 'SHA-384',
})
