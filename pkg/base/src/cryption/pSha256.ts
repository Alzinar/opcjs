import { concatBytes } from '../utils/bytes.js'

import { importHmacSha256Key, signHmacSha256 } from './hmacSha256.js'

/**
 * P_SHA256 pseudo-random function (OPC 10000-6 §6.7.6, RFC 5246 §5). Conformance unit
 * "KeyDerivationAlgorithm_P-SHA2-256".
 *
 * @param secret - PRF secret; must not be empty.
 * @param seed - PRF seed.
 * @param length - Number of bytes to generate.
 */
export async function derivePSha256(
  secret: Uint8Array,
  seed: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await importHmacSha256Key(secret)
  const output = new Uint8Array(length)
  let position = 0
  let a = seed
  while (position < length) {
    a = await signHmacSha256(key, a)
    const block = await signHmacSha256(key, concatBytes(a, seed))
    output.set(block.subarray(0, length - position), position)
    position += block.length
  }
  return output
}
