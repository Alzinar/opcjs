import { splitCertificateChain } from '../certificates/certificateCrypto.js'
import type { CertificateKeyType } from '../certificates/certificateKeyType.js'
import type { ICertificateStore, OwnCertificate } from '../certificates/iCertificateStore.js'
import { completeOwnCertificate, importOwnCertificate } from '../certificates/ownCertificate.js'

import { hasKeyType } from './certificateRequirements.js'

/**
 * ApplicationInstanceCertificate of this application with its private key.
 *
 * WebCrypto binds a key to one algorithm, so the same RSA key is held several times.
 */
export type ApplicationIdentity = {
  /** DER-encoded certificate, without issuer certificates. */
  certificate: Uint8Array
  /** `certificate` followed by its issuer certificates, as far as they are known. */
  certificateChain?: Uint8Array
  /** Private key for signatures: RSA-PKCS15-SHA2-256, ECDSA or Ed25519, see the certificate. */
  signingKey: CryptoKey
  /** RSA only: private key for RSA-OAEP-SHA1 decryption. */
  decryptionKey?: CryptoKey
  /** RSA only: private key for RSA-OAEP-SHA2-256 decryption. */
  oaepSha256DecryptionKey?: CryptoKey
  /** RSA only: private key for RSA-PSS-SHA2-256 signatures. */
  pssSigningKey?: CryptoKey
}

function toIdentity({
  certificate,
  privateKey,
  ...otherKeys
}: OwnCertificate): ApplicationIdentity {
  return {
    certificate: splitCertificateChain(certificate)[0],
    certificateChain: certificate,
    signingKey: privateKey,
    decryptionKey: otherKeys.decryptionKey,
    oaepSha256DecryptionKey: otherKeys.oaepSha256DecryptionKey,
    pssSigningKey: otherKeys.pssSigningKey,
  }
}

/**
 * Creates an identity from a certificate and its private key.
 *
 * @param certificate - DER-encoded certificate, optionally followed by its issuer certificates.
 * @param pkcs8Der - PKCS#8 DER-encoded private key.
 */
export async function createApplicationIdentity(
  certificate: Uint8Array,
  pkcs8Der: Uint8Array,
): Promise<ApplicationIdentity> {
  return toIdentity(await importOwnCertificate(certificate, pkcs8Der))
}

/**
 * Loads an own certificate and its keys from a certificate store.
 *
 * @param keyType - Kind of the key. Default: RSA.
 * @returns `undefined` if the store has no such certificate. Keys that the store does not provide
 *   are missing; use `SecurityPolicy.isIdentityUsable` to find out whether that matters.
 */
export async function loadApplicationIdentity(
  store: ICertificateStore,
  keyType: CertificateKeyType = 'rsa',
): Promise<ApplicationIdentity | undefined> {
  const own = await store.getOwn(keyType)
  // Stores written for one certificate may ignore the parameter.
  if (!own || !hasKeyType(splitCertificateChain(own.certificate)[0], keyType)) {
    return undefined
  }
  return toIdentity(await completeOwnCertificate(own))
}
