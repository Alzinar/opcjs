import {
  importPrivateKeyPkcs8,
  splitCertificateChain,
} from '../certificates/certificateCrypto.js'
import type { ICertificateStore } from '../certificates/iCertificateStore.js'
import { importRsaOaepSha1PrivateKey } from '../cryption/rsaOaepSha1.js'

/**
 * ApplicationInstanceCertificate of this application with its private key.
 *
 * WebCrypto binds a key to one algorithm, so the same RSA key is held twice.
 */
export type ApplicationIdentity = {
  /** DER-encoded certificate, without issuer certificates. */
  certificate: Uint8Array
  /** Private key for RSA-PKCS15-SHA2-256 signatures. */
  signingKey: CryptoKey
  /** Private key for RSA-OAEP-SHA1 decryption. */
  decryptionKey: CryptoKey
}

/**
 * Creates an identity from a certificate and its private key.
 *
 * @param certificate - DER-encoded certificate; issuer certificates after it are ignored.
 * @param pkcs8Der - PKCS#8 DER-encoded RSA private key.
 */
export async function createApplicationIdentity(
  certificate: Uint8Array,
  pkcs8Der: Uint8Array,
): Promise<ApplicationIdentity> {
  return {
    certificate: splitCertificateChain(certificate)[0],
    signingKey: await importPrivateKeyPkcs8(pkcs8Der),
    decryptionKey: await importRsaOaepSha1PrivateKey(pkcs8Der),
  }
}

/**
 * Loads the own certificate and keys of a certificate store.
 *
 * @returns `undefined` if the store has no own certificate, or does not provide a decryption key.
 */
export async function loadApplicationIdentity(
  store: ICertificateStore,
): Promise<ApplicationIdentity | undefined> {
  const own = await store.getOwn()
  if (!own?.decryptionKey) {
    return undefined
  }
  return {
    certificate: splitCertificateChain(own.certificate)[0],
    signingKey: own.privateKey,
    decryptionKey: own.decryptionKey,
  }
}
