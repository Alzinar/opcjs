/**
 * HMAC with SHA2-256 on top of WebCrypto. Conformance unit
 * "SymmetricSignatureAlgorithm_HMAC-SHA2-256".
 */

const HMAC_SHA256_ALGORITHM = { name: 'HMAC', hash: 'SHA-256' } as const

/** Length of an HMAC-SHA2-256 signature in bytes. */
export const HMAC_SHA256_LENGTH = 32

/** Imports a raw key for {@link signHmacSha256} and {@link verifyHmacSha256}. */
export async function importHmacSha256Key(rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    rawKey as Uint8Array<ArrayBuffer>,
    HMAC_SHA256_ALGORITHM,
    false,
    ['sign', 'verify'],
  )
}

/** Calculates the signature of `data`. */
export async function signHmacSha256(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data as Uint8Array<ArrayBuffer>))
}

/** Checks the signature of `data`; WebCrypto compares in constant time. */
export async function verifyHmacSha256(
  key: CryptoKey,
  data: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  return crypto.subtle.verify(
    'HMAC',
    key,
    signature as Uint8Array<ArrayBuffer>,
    data as Uint8Array<ArrayBuffer>,
  )
}
