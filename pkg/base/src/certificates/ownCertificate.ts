import { rsaOaepSha1, rsaOaepSha256 } from '../cryption/rsaOaep.js'
import {
  ecdsaP256Sha256,
  ecdsaP384Sha384,
  ed25519,
  rsaPkcs15Sha256,
  rsaPssSha256,
} from '../cryption/signatureAlgorithms.js'
import type { SignatureAlgorithm } from '../cryption/signatureAlgorithms.js'

import { exportPrivateKeyPkcs8, parseCertificate, splitCertificateChain } from './certificateCrypto.js'
import { getCertificateKeyType } from './certificateKeyType.js'
import type { CertificateKeyType } from './certificateKeyType.js'
import type { OwnCertificate } from './iCertificateStore.js'

/** Algorithm of `OwnCertificate.privateKey`. */
const SIGNATURE_ALGORITHMS: Record<CertificateKeyType, SignatureAlgorithm> = {
  rsa: rsaPkcs15Sha256,
  nistP256: ecdsaP256Sha256,
  nistP384: ecdsaP384Sha384,
  curve25519: ed25519,
}

/** Imports an RSA key once more for each of the other algorithms the SecurityPolicies need. */
async function importRsaKeyVariants(
  pkcs8Der: Uint8Array,
): Promise<Pick<OwnCertificate, 'decryptionKey' | 'oaepSha256DecryptionKey' | 'pssSigningKey'>> {
  const [decryptionKey, oaepSha256DecryptionKey, pssSigningKey] = await Promise.all([
    rsaOaepSha1.importPrivateKey(pkcs8Der),
    rsaOaepSha256.importPrivateKey(pkcs8Der),
    rsaPssSha256.importPrivateKey(pkcs8Der),
  ])
  return { decryptionKey, oaepSha256DecryptionKey, pssSigningKey }
}

/**
 * Imports an own certificate and its private key for all algorithms that the SecurityPolicies use
 * with this kind of key.
 *
 * @param certificate - DER-encoded certificate, optionally followed by its issuers.
 * @param pkcs8Der - PKCS#8 DER-encoded private key.
 * @throws If no supported SecurityPolicy uses the kind of key, or the private key is of another kind.
 */
export async function importOwnCertificate(
  certificate: Uint8Array,
  pkcs8Der: Uint8Array,
): Promise<OwnCertificate> {
  const keyType = getCertificateKeyType(parseCertificate(splitCertificateChain(certificate)[0]))
  if (!keyType) {
    throw new Error('The certificate has a key that no supported SecurityPolicy uses.')
  }
  return {
    certificate,
    privateKey: await SIGNATURE_ALGORITHMS[keyType].importPrivateKey(pkcs8Der),
    ...(keyType === 'rsa' ? await importRsaKeyVariants(pkcs8Der) : {}),
  }
}

/** Returns whether the private key belongs to the certificate. */
export async function isMatchingKeyPair({ certificate, privateKey }: OwnCertificate): Promise<boolean> {
  const [leaf] = splitCertificateChain(certificate)
  const keyType = getCertificateKeyType(parseCertificate(leaf))
  if (!keyType) {
    return false
  }
  const algorithm = SIGNATURE_ALGORITHMS[keyType]
  const data = crypto.getRandomValues(new Uint8Array(32))
  const signature = await algorithm.sign(privateKey, data)
  return algorithm.verify(await algorithm.importPublicKey(leaf), data, signature)
}

/**
 * Adds the missing variants of an RSA key, which is only possible if `privateKey` is extractable.
 * Otherwise the certificate is returned unchanged.
 */
export async function completeOwnCertificate(own: OwnCertificate): Promise<OwnCertificate> {
  const isComplete = own.decryptionKey && own.oaepSha256DecryptionKey && own.pssSigningKey
  if (isComplete || !own.privateKey.extractable || !own.privateKey.algorithm.name.startsWith('RSA')) {
    return own
  }
  return { ...own, ...(await importRsaKeyVariants(await exportPrivateKeyPkcs8(own.privateKey))) }
}
