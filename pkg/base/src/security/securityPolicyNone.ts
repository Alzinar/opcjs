import { ChunkSecurity } from '../cryption/chunkSecurity.js'

import type { SecurityPolicy } from './securityPolicy.js'

/** URI of SecurityPolicy None. */
export const SECURITY_POLICY_NONE_URI = 'http://opcfoundation.org/UA/SecurityPolicy#None'

/** SecurityPolicy None: messages are neither signed nor encrypted. */
export const securityPolicyNone: SecurityPolicy = {
  uri: SECURITY_POLICY_NONE_URI,
  securityLevel: 0,
  asymmetricSignatureUri: '',
  asymmetricEncryptionUri: '',
  hasLegacySequenceNumbers: true,
  // Nonces are ignored with SecurityMode None (OPC 10000-6 §6.7.4).
  isNonceValid: () => true,
  checkCertificate: () => undefined,
  isIdentityUsable: () => true,
  createAsymmetricSecurity: () => Promise.resolve(ChunkSecurity.none),
  createKeyAgreement: () => ({
    startExchange: () =>
      Promise.resolve({
        nonce: new Uint8Array(0),
        deriveSecurity: () => Promise.resolve(ChunkSecurity.none),
      }),
  }),
  getSignatureLength: () => 0,
  getRemoteSignatureLength: () => Promise.resolve(0),
  sign: () => Promise.resolve(new Uint8Array(0)),
  verify: () => Promise.resolve(true),
  encrypt: (_certificate, plainText) => Promise.resolve(plainText),
  decrypt: (_local, cipherText) => Promise.resolve(cipherText),
}
