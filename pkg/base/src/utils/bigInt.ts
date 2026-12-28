/** Decodes a big-endian unsigned integer. */
export function bytesToBigInt(bytes: Uint8Array): bigint {
  let hex = '0x0'
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return BigInt(hex)
}

/**
 * Encodes an unsigned integer as big-endian bytes, padded with zeros to `length`.
 *
 * @throws {RangeError} If the value does not fit.
 */
export function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const hex = value.toString(16).padStart(length * 2, '0')
  if (value < 0n || hex.length > length * 2) {
    throw new RangeError(`The value does not fit into ${length} bytes.`)
  }
  return Uint8Array.from({ length }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
  )
}
