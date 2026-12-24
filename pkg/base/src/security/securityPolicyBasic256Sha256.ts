import { AES256_KEY_LENGTH } from '../cryption/aesCbc.js'
import { rsaOaepSha1 } from '../cryption/rsaOaep.js'
import { rsaPkcs15Sha256 } from '../cryption/signatureAlgorithms.js'

import { createRsaSecurityPolicy } from './rsaSecurityPolicy.js'

/** URI of SecurityPolicy Basic256Sha256. */
export const SECURITY_POLICY_BASIC256SHA256_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256'

/**
 * SecurityPolicy [B] – Basic256Sha256 (https://profiles.opcfoundation.org/profile/2059).
 *
 * RSA-OAEP-SHA1 and RSA-PKCS15-SHA2-256 secure the OpenSecureChannel messages, AES256-CBC and
 * HMAC-SHA2-256 all others, with keys derived by P-SHA2-256.
 */
export const securityPolicyBasic256Sha256 = createRsaSecurityPolicy({
  uri: SECURITY_POLICY_BASIC256SHA256_URI,
  securityLevel: 1,
  signature: rsaPkcs15Sha256,
  encryption: rsaOaepSha1,
  encryptionKeyLength: AES256_KEY_LENGTH,
  getSigningKey: (identity) => identity.signingKey,
  getDecryptionKey: (identity) => identity.decryptionKey,
})
