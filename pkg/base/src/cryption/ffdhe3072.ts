/**
 * Finite field Diffie-Hellman with the group ffdhe3072 (OPC 10000-6 §6.9, RFC 7919). Conformance
 * unit "EphemeralKeyAlgorithm_RSADH".
 *
 * WebCrypto has no finite field Diffie-Hellman, so this module calculates with BigInt.
 *
 * NOTE: BigInt operations do not run in constant time, so somebody who measures the duration of
 * many calculations with the same private key very precisely could learn something about it. What
 * limits this: every private key is random and used for one key exchange only, and the sequence of
 * operations does not depend on the key. The key also remains in memory until it is garbage
 * collected, as a BigInt cannot be overwritten. Prefer an ECC policy if this is a concern.
 */
import { bigIntToBytes, bytesToBigInt } from '../utils/bigInt.js'

import { InvalidPublicKeyError } from './keyExchange.js'
import type { KeyExchangeAlgorithm } from './keyExchange.js'

/** Modulus p of the group (RFC 7919 §A.2). It is a safe prime. */
const PRIME = BigInt(
  '0xFFFFFFFFFFFFFFFFADF85458A2BB4A9AAFDC5620273D3CF1D8B9C583CE2D3695' +
    'A9E13641146433FBCC939DCE249B3EF97D2FE363630C75D8F681B202AEC4617A' +
    'D3DF1ED5D5FD65612433F51F5F066ED0856365553DED1AF3B557135E7F57C935' +
    '984F0C70E0E68B77E2A689DAF3EFE8721DF158A136ADE73530ACCA4F483A797A' +
    'BC0AB182B324FB61D108A94BB2C8E3FBB96ADAB760D7F4681D4F42A3DE394DF4' +
    'AE56EDE76372BB190B07A7C8EE0A6D709E02FCE1CDF7E2ECC03404CD28342F61' +
    '9172FE9CE98583FF8E4F1232EEF28183C3FE3B1B4C6FAD733BB5FCBC2EC22005' +
    'C58EF1837D1683B2C6F34A26C1B2EFFA886B4238611FCFDCDE355B3B6519035B' +
    'BC34F4DEF99C023861B46FC9D6E6C9077AD91D2691F7F7EE598CB0FAC186D91C' +
    'AEFE130985139270B4130C93BC437944F4FD4452E2D74DD364F2E21E71F54BFF' +
    '5CAE82AB9C9DF69EE86D2BC522363A0DABC521979B0DEADA1DBF9A42D5C4484E' +
    '0ABCD06BFA53DDEF3C1B20EE3FD59D7C25E41D2B66C62E37FFFFFFFFFFFFFFFF',
)
const GENERATOR = 2n

/** Length of the modulus, and so of public keys and shared secrets, in bytes. */
const MODULUS_LENGTH = 384

/** Length of private keys (OPC 10000-6 §6.9, Table 72). */
const PRIVATE_KEY_BITS = 275

/** Creates a random private key of exactly {@link PRIVATE_KEY_BITS} bits. */
function createPrivateKey(): bigint {
  const random = bytesToBigInt(
    crypto.getRandomValues(new Uint8Array(Math.ceil(PRIVATE_KEY_BITS / 8))),
  )
  const highestBit = 1n << BigInt(PRIVATE_KEY_BITS - 1)
  return BigInt.asUintN(PRIVATE_KEY_BITS, random) | highestBit
}

/**
 * Calculates `base ** privateKey` modulo the prime with a Montgomery ladder, which does the same
 * operations for every bit of the private key.
 */
function power(base: bigint, privateKey: bigint): bigint {
  const powers: [bigint, bigint] = [1n, base]
  for (let bit = PRIVATE_KEY_BITS - 1; bit >= 0; bit--) {
    const value = Number((privateKey >> BigInt(bit)) & 1n) as 0 | 1
    const product = (powers[0] * powers[1]) % PRIME
    const square = (powers[value] * powers[value]) % PRIME
    powers[value] = square
    powers[(1 - value) as 0 | 1] = product
  }
  return powers[0]
}

/**
 * Decodes the public key of a peer and checks its range (RFC 7919 §5.1). The excluded values would
 * lead to a shared secret that everybody can guess. As the modulus is a safe prime, no other
 * values with this problem exist.
 */
function decodePublicKey(publicKey: Uint8Array): bigint {
  const value = publicKey.length === MODULUS_LENGTH ? bytesToBigInt(publicKey) : 0n
  if (value < 2n || value > PRIME - 2n) {
    throw new InvalidPublicKeyError()
  }
  return value
}

/** Diffie-Hellman with ffdhe3072. Values are encoded as big-endian integers padded with zeros. */
export const ffdhe3072: KeyExchangeAlgorithm = {
  publicKeyLength: MODULUS_LENGTH,
  generateKeyPair: async () => {
    const privateKey = createPrivateKey()
    return {
      publicKey: bigIntToBytes(power(GENERATOR, privateKey), MODULUS_LENGTH),
      deriveSharedSecret: async (remotePublicKey) =>
        bigIntToBytes(power(decodePublicKey(remotePublicKey), privateKey), MODULUS_LENGTH),
    }
  },
}
