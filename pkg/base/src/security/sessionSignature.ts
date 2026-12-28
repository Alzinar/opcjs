/**
 * Signatures exchanged by CreateSession and ActivateSession (OPC 10000-4 §6.1.8). SecurityPolicies
 * with SecureChannelEnhancements use channel bound signatures (Table 101), all others the legacy
 * calculation (Table 102).
 */
import { getThumbprint, splitCertificateChain } from '../certificates/certificateCrypto.js'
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
 * Proves possession of the own certificate by signing the peer's certificate and nonce, which is
 * the legacy calculation. Returns an empty signature for SecurityPolicy None.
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

/** The nonces of a Session, as far as signatures depend on them. */
export type SessionNonces = {
  /** ClientNonce of the CreateSession request, also after the channel was replaced. */
  clientNonce: Uint8Array
  /** Last ServerNonce returned by CreateSession or ActivateSession. */
  serverNonce: Uint8Array
}

/**
 * Collects the data of a channel bound signature (OPC 10000-4 §6.1.8, Table 101).
 *
 * The certificates of the Session have to be those of the channel, so they appear twice.
 */
async function getChannelBoundData(
  security: ChannelSecurity,
  signer: 'client' | 'server',
  isLocalSigner: boolean,
  { clientNonce, serverNonce }: SessionNonces,
): Promise<Uint8Array> {
  const { certificates } = security
  const { enhancements } = security.policy
  if (!certificates || !enhancements) {
    throw new Error('The SecurityPolicy has no channel bound signatures.')
  }
  const isLocalClient = isLocalSigner === (signer === 'client')
  const localCertificate = certificates.local.certificate
  const [clientCertificate, serverCertificate] = isLocalClient
    ? [localCertificate, certificates.remoteCertificate]
    : [certificates.remoteCertificate, localCertificate]
  const hash = enhancements.certificateThumbprintHash
  const [channelThumbprint, clientHash, serverHash] = await Promise.all([
    security.getChannelThumbprint(),
    getThumbprint(clientCertificate, hash),
    getThumbprint(serverCertificate, hash),
  ])
  return signer === 'server'
    ? concatBytes(channelThumbprint, clientNonce, serverHash, clientHash, serverNonce)
    : concatBytes(channelThumbprint, serverNonce, serverHash, serverHash, clientHash, clientNonce)
}

/** Signs channel bound data. The algorithm is not stated, as the SecurityPolicy defines it. */
async function signChannelBound(
  security: ChannelSecurity,
  signer: 'client' | 'server',
  nonces: SessionNonces,
): Promise<SignatureData> {
  if (!security.certificates) {
    throw new Error('A channel bound signature requires certificates.')
  }
  const signatureData = new SignatureData()
  signatureData.algorithm = null
  signatureData.signature = await security.policy.sign(
    security.certificates.local,
    await getChannelBoundData(security, signer, true, nonces),
  )
  return signatureData
}

/** Verifies channel bound data, and ignores the algorithm as demanded by the specification. */
async function verifyChannelBound(
  security: ChannelSecurity,
  signer: 'client' | 'server',
  signatureData: SignatureData | null | undefined,
  nonces: SessionNonces,
): Promise<boolean> {
  if (!security.certificates || !signatureData?.signature) {
    return false
  }
  return security.policy.verify(
    security.certificates.remoteCertificate,
    await getChannelBoundData(security, signer, false, nonces),
    signatureData.signature,
  )
}

/** Creates the ServerSignature of the CreateSession response; empty for SecurityPolicy None. */
export function createServerSignature(
  security: ChannelSecurity,
  nonces: SessionNonces,
): Promise<SignatureData> {
  return security.policy.enhancements
    ? signChannelBound(security, 'server', nonces)
    : signSessionData(security, nonces.clientNonce)
}

/**
 * Checks the ServerSignature of the CreateSession response. Always succeeds for SecurityPolicy None.
 *
 * @param sentCertificate - Own certificate as sent to the server, including any issuers.
 */
export function verifyServerSignature(
  security: ChannelSecurity,
  signatureData: SignatureData | null | undefined,
  sentCertificate: Uint8Array,
  nonces: SessionNonces,
): Promise<boolean> {
  return security.policy.enhancements
    ? verifyChannelBound(security, 'server', signatureData, nonces)
    : verifySessionSignature(security, signatureData, sentCertificate, nonces.clientNonce)
}

/**
 * Creates the ClientSignature of the ActivateSession request; empty for SecurityPolicy None. The
 * ServerSignature must have been verified before.
 */
export function createClientSignature(
  security: ChannelSecurity,
  nonces: SessionNonces,
): Promise<SignatureData> {
  return security.policy.enhancements
    ? signChannelBound(security, 'client', nonces)
    : signSessionData(security, nonces.serverNonce)
}

/**
 * Checks the ClientSignature of the ActivateSession request. Always succeeds for SecurityPolicy
 * None.
 *
 * @param sentCertificate - Own certificate as sent to the client, including any issuers.
 */
export function verifyClientSignature(
  security: ChannelSecurity,
  signatureData: SignatureData | null | undefined,
  sentCertificate: Uint8Array,
  nonces: SessionNonces,
): Promise<boolean> {
  return security.policy.enhancements
    ? verifyChannelBound(security, 'client', signatureData, nonces)
    : verifySessionSignature(security, signatureData, sentCertificate, nonces.serverNonce)
}
