/** Hash functions used by the KeyDerivationAlgorithms. */
export type HkdfHash = 'SHA-256' | 'SHA-384'

/**
 * HKDF (RFC 5869) on top of WebCrypto. Conformance units "KeyDerivationAlgorithm_HKDF-SHA2-256"
 * and "KeyDerivationAlgorithm_HKDF-SHA2-384".
 *
 * OPC UA uses the same bytes as salt and info (OPC 10000-6 §6.8.1).
 *
 * @param inputKeyMaterial - Shared secret (IKM).
 * @param length - Number of bytes to generate.
 */
export async function deriveHkdf(
  hash: HkdfHash,
  inputKeyMaterial: Uint8Array,
  saltAndInfo: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    inputKeyMaterial as Uint8Array<ArrayBuffer>,
    'HKDF',
    false,
    ['deriveBits'],
  )
  const salt = saltAndInfo as Uint8Array<ArrayBuffer>
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash, salt, info: salt }, key, length * 8),
  )
}
