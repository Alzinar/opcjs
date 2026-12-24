import { AES256_KEY_LENGTH } from '../cryption/aesCbc.js'
import { rsaOaepSha256 } from '../cryption/rsaOaep.js'
import { rsaPssSha256 } from '../cryption/signatureAlgorithms.js'

import { createRsaSecurityPolicy } from './rsaSecurityPolicy.js'

/** URI of SecurityPolicy Aes256_Sha256_RsaPss. */
export const SECURITY_POLICY_AES256_SHA256_RSAPSS_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#Aes256_Sha256_RsaPss'

/**
 * SecurityPolicy – Aes256-Sha256-RsaPss (https://profiles.opcfoundation.org/profile/2060).
 *
 * RSA-OAEP-SHA2-256 and RSA-PSS-SHA2-256 secure the OpenSecureChannel messages, AES256-CBC and
 * HMAC-SHA2-256 all others, with keys derived by P-SHA2-256.
 */
export const securityPolicyAes256Sha256RsaPss = createRsaSecurityPolicy({
  uri: SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
  securityLevel: 3,
  signature: rsaPssSha256,
  encryption: rsaOaepSha256,
  encryptionKeyLength: AES256_KEY_LENGTH,
  getSigningKey: (identity) => identity.pssSigningKey,
  getDecryptionKey: (identity) => identity.oaepSha256DecryptionKey,
})
