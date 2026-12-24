import { AES128_KEY_LENGTH } from '../cryption/aesCbc.js'
import { rsaOaepSha1 } from '../cryption/rsaOaep.js'
import { rsaPkcs15Sha256 } from '../cryption/signatureAlgorithms.js'

import { createRsaSecurityPolicy } from './rsaSecurityPolicy.js'

/** URI of SecurityPolicy Aes128_Sha256_RsaOaep. */
export const SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#Aes128_Sha256_RsaOaep'

/**
 * SecurityPolicy [A] – Aes128-Sha256-RsaOaep (https://profiles.opcfoundation.org/profile/2058).
 *
 * Like Basic256Sha256, but with AES128-CBC.
 */
export const securityPolicyAes128Sha256RsaOaep = createRsaSecurityPolicy({
  uri: SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
  securityLevel: 2,
  signature: rsaPkcs15Sha256,
  encryption: rsaOaepSha1,
  encryptionKeyLength: AES128_KEY_LENGTH,
  getSigningKey: (identity) => identity.signingKey,
  getDecryptionKey: (identity) => identity.decryptionKey,
})
