/**
 * Asymmetric signature algorithms of the SecurityPolicies, on top of WebCrypto. Conformance units
 * "AsymmetricSignatureAlgorithm_RSA-PKCS15-SHA2-256", "…_RSA-PSS-SHA2-256",
 * "…_ECDSA-SHA2-256", "…_ECDSA-SHA2-384" and "…_PureEdDSA-25519".
 */
import { parseCertificate } from '../certificates/certificateCrypto.js'

/** An asymmetric signature algorithm. */
export type SignatureAlgorithm = {
  /** Algorithm URI; empty for the algorithms of ECC policies, which do not transmit it. */
  readonly uri: string

  /**
   * Imports the public key of a DER-encoded certificate for {@link verify}.
   *
   * @throws If the bytes are not a certificate or its key does not suit the algorithm.
   */
  importPublicKey(certificateDer: Uint8Array): Promise<CryptoKey>

  /**
   * Imports a PKCS#8 DER-encoded private key for {@link sign}.
   *
   * @throws If the bytes are not a private key that suits the algorithm.
   */
  importPrivateKey(pkcs8Der: Uint8Array): Promise<CryptoKey>

  /** Length of the signatures created with a key, in bytes. */
  getSignatureLength(key: CryptoKey): number

  /** Signs `data`. */
  sign(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array>

  /** Checks the signature of `data`. */
  verify(publicKey: CryptoKey, data: Uint8Array, signature: Uint8Array): Promise<boolean>
}

type WebCryptoSignature = {
  uri: string
  keyAlgorithm: RsaHashedImportParams | EcKeyImportParams | { name: string }
  operation: RsaPssParams | EcdsaParams | { name: string }
  getSignatureLength: (key: CryptoKey) => number
}

function createSignatureAlgorithm(parameters: WebCryptoSignature): SignatureAlgorithm {
  const { uri, keyAlgorithm, operation, getSignatureLength } = parameters
  return {
    uri,
    getSignatureLength,
    importPublicKey: async (certificateDer) =>
      crypto.subtle.importKey(
        'spki',
        parseCertificate(certificateDer).publicKey.rawData,
        keyAlgorithm,
        true,
        ['verify'],
      ),
    importPrivateKey: async (pkcs8Der) =>
      crypto.subtle.importKey('pkcs8', pkcs8Der as Uint8Array<ArrayBuffer>, keyAlgorithm, false, [
        'sign',
      ]),
    sign: async (privateKey, data) =>
      new Uint8Array(
        await crypto.subtle.sign(operation, privateKey, data as Uint8Array<ArrayBuffer>),
      ),
    verify: async (publicKey, data, signature) =>
      crypto.subtle.verify(
        operation,
        publicKey,
        signature as Uint8Array<ArrayBuffer>,
        data as Uint8Array<ArrayBuffer>,
      ),
  }
}

/** An RSA signature is as long as the modulus. */
function getRsaSignatureLength(key: CryptoKey): number {
  return Math.ceil((key.algorithm as RsaHashedKeyAlgorithm).modulusLength / 8)
}

/** RSASSA-PKCS1-v1_5 with SHA2-256. */
export const rsaPkcs15Sha256 = createSignatureAlgorithm({
  uri: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  keyAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
  operation: { name: 'RSASSA-PKCS1-v1_5' },
  getSignatureLength: getRsaSignatureLength,
})

/** RSASSA-PSS with SHA2-256, also for MGF1, and a salt of 32 bytes. */
export const rsaPssSha256 = createSignatureAlgorithm({
  uri: 'http://opcfoundation.org/UA/security/rsa-pss-sha2-256',
  keyAlgorithm: { name: 'RSA-PSS', hash: 'SHA-256' },
  operation: { name: 'RSA-PSS', saltLength: 32 },
  getSignatureLength: getRsaSignatureLength,
})

/** ECDSA with curve P-256 and SHA2-256. A signature consists of r and s, 32 bytes each. */
export const ecdsaP256Sha256 = createSignatureAlgorithm({
  uri: '',
  keyAlgorithm: { name: 'ECDSA', namedCurve: 'P-256' },
  operation: { name: 'ECDSA', hash: 'SHA-256' },
  getSignatureLength: () => 64,
})

/** ECDSA with curve P-384 and SHA2-384. A signature consists of r and s, 48 bytes each. */
export const ecdsaP384Sha384 = createSignatureAlgorithm({
  uri: '',
  keyAlgorithm: { name: 'ECDSA', namedCurve: 'P-384' },
  operation: { name: 'ECDSA', hash: 'SHA-384' },
  getSignatureLength: () => 96,
})

/** PureEdDSA with curve 25519 (RFC 8032). */
export const ed25519 = createSignatureAlgorithm({
  uri: '',
  keyAlgorithm: { name: 'Ed25519' },
  operation: { name: 'Ed25519' },
  getSignatureLength: () => 64,
})
