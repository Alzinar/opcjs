/**
 * RSASSA-PKCS1-v1_5 signatures with SHA2-256 on top of WebCrypto. Conformance unit
 * "AsymmetricSignatureAlgorithm_RSA-PKCS15-SHA2-256".
 */
import { CERTIFICATE_SIGNING_ALGORITHM, parseCertificate } from '../certificates/certificateCrypto.js'

/** Algorithm URI of RSA-PKCS15 with SHA2-256. */
export const RSA_PKCS15_SHA256_URI = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'

/**
 * Imports the public key of a DER-encoded certificate for {@link verifyRsaPkcs15Sha256}.
 *
 * @throws If the bytes are not a certificate or its key is not an RSA key.
 */
export async function importRsaPkcs15Sha256PublicKey(
  certificateDer: Uint8Array,
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'spki',
    parseCertificate(certificateDer).publicKey.rawData,
    CERTIFICATE_SIGNING_ALGORITHM,
    true,
    ['verify'],
  )
}

/** Signs `data`. The signature is as long as the RSA modulus. */
export async function signRsaPkcs15Sha256(
  privateKey: CryptoKey,
  data: Uint8Array,
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.sign(
      CERTIFICATE_SIGNING_ALGORITHM,
      privateKey,
      data as Uint8Array<ArrayBuffer>,
    ),
  )
}

/** Checks the signature of `data`. */
export async function verifyRsaPkcs15Sha256(
  publicKey: CryptoKey,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  return crypto.subtle.verify(
    CERTIFICATE_SIGNING_ALGORITHM,
    publicKey,
    signature as Uint8Array<ArrayBuffer>,
    data as Uint8Array<ArrayBuffer>,
  )
}
