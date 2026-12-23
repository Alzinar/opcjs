/**
 * Signatures exchanged by CreateSession and ActivateSession, with the legacy calculation for
 * SecurityPolicies without SecureChannelEnhancements (OPC 10000-4 §6.1.8, Table 102).
 */
import { splitCertificateChain } from '../certificates/certificateCrypto.js'
import { SignatureData } from '../schema/types.js'
import { concatBytes } from '../utils/bytes.js'

import type { ChannelSecurity } from './channelSecurity.js'

// Limits for the nonces of CreateSession and ActivateSession (OPC 10000-4 §5.7.2.2, §5.7.3.2).
const MIN_NONCE_LENGTH = 32
const MAX_NONCE_LENGTH = 128

/** Creates a random ClientNonce or ServerNonce for CreateSession or ActivateSession. */
export function createSessionNonce(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(MIN_NONCE_LENGTH))
}

/** Whether a nonce received with CreateSession or ActivateSession has an allowed length. */
export function isSessionNonceValid(nonce: Uint8Array | null | undefined): nonce is Uint8Array {
  return !!nonce && nonce.length >= MIN_NONCE_LENGTH && nonce.length <= MAX_NONCE_LENGTH
}

/**
 * Proves possession of the own certificate by signing the peer's certificate and nonce.
 * Returns an empty signature for SecurityPolicy None.
 *
 * @param remoteNonce - Last nonce received from the peer.
 */
export async function signSessionData(
  security: ChannelSecurity,
  remoteNonce: Uint8Array,
): Promise<SignatureData> {
  const signatureData = new SignatureData()
  signatureData.algorithm = null
  signatureData.signature = null
  if (security.certificates) {
    const { local, remoteCertificate } = security.certificates
    signatureData.algorithm = security.policy.asymmetricSignatureUri
    signatureData.signature = await security.policy.sign(
      local,
      concatBytes(remoteCertificate, remoteNonce),
    )
  }
  return signatureData
}

/**
 * Checks a signature the peer created with {@link signSessionData}.
 *
 * @param signatureData - Signature received from the peer.
 * @param sentCertificate - Own certificate as sent to the peer, including any issuers.
 * @param sentNonce - Last nonce sent to the peer.
 */
export async function verifySessionSignature(
  security: ChannelSecurity,
  signatureData: SignatureData | null | undefined,
  sentCertificate: Uint8Array,
  sentNonce: Uint8Array,
): Promise<boolean> {
  if (!security.certificates) {
    return true
  }
  const signature = signatureData?.signature
  if (!signature || signatureData.algorithm !== security.policy.asymmetricSignatureUri) {
    return false
  }
  // Legacy implementations may sign the whole chain instead of the leaf (OPC 10000-4 §6.1.8).
  for (const certificate of [splitCertificateChain(sentCertificate)[0], sentCertificate]) {
    const data = concatBytes(certificate, sentNonce)
    if (await security.policy.verify(security.certificates.remoteCertificate, data, signature)) {
      return true
    }
  }
  return false
}
