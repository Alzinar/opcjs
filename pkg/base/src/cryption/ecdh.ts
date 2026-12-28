/**
 * Key exchange with elliptic curves, on top of WebCrypto. Conformance units
 * "EphemeralKeyAlgorithm_ECC-nistP256", "…_ECC-nistP384" and "…_ECC-curve25519".
 */
import { concatBytes } from '../utils/bytes.js'

import { InvalidPublicKeyError } from './keyExchange.js'
import type { KeyExchangeAlgorithm } from './keyExchange.js'

type CurveParameters = {
  algorithm: { name: 'ECDH'; namedCurve: string } | { name: 'X25519' }
  publicKeyLength: number
  sharedSecretLength: number
  /** Bytes that WebCrypto puts in front of the encoding used by OPC UA. */
  rawPrefix: Uint8Array
}

function createEcdh(parameters: CurveParameters): KeyExchangeAlgorithm {
  const { algorithm, publicKeyLength, sharedSecretLength, rawPrefix } = parameters

  // WebCrypto checks that the coordinates belong to a point on the curve (RFC 8422 §5.11).
  const importPublicKey = async (publicKey: Uint8Array): Promise<CryptoKey> => {
    try {
      if (publicKey.length !== publicKeyLength) {
        throw new RangeError('Unexpected key length.')
      }
      const rawKey = concatBytes(rawPrefix, publicKey) as Uint8Array<ArrayBuffer>
      return await crypto.subtle.importKey('raw', rawKey, algorithm, true, [])
    } catch {
      throw new InvalidPublicKeyError()
    }
  }

  return {
    publicKeyLength,
    generateKeyPair: async () => {
      const keyPair = (await crypto.subtle.generateKey(algorithm, false, [
        'deriveBits',
      ])) as CryptoKeyPair
      const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
      return {
        publicKey: rawKey.slice(rawPrefix.length),
        deriveSharedSecret: async (remotePublicKey) => {
          const remoteKey = await importPublicKey(remotePublicKey)
          const secret = await deriveBits(algorithm.name, keyPair.privateKey, remoteKey)
          // Points of small order yield zero, i.e. a secret known to everyone (RFC 7748 §6.1).
          if (secret.length !== sharedSecretLength || secret.every((byte) => byte === 0)) {
            throw new InvalidPublicKeyError()
          }
          return secret
        },
      }
    },
  }

  async function deriveBits(
    name: string,
    privateKey: CryptoKey,
    remoteKey: CryptoKey,
  ): Promise<Uint8Array> {
    try {
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name, public: remoteKey },
          privateKey,
          sharedSecretLength * 8,
        ),
      )
    } catch {
      // Some implementations of WebCrypto already refuse points of small order.
      throw new InvalidPublicKeyError()
    }
  }
}

/** Marks an uncompressed point (SEC 1 §2.3.3). OPC UA only transmits the two coordinates. */
const UNCOMPRESSED_POINT = Uint8Array.of(0x04)

/** ECDH with curve P-256. The shared secret is the x-coordinate (RFC 8422 §5.10). */
export const ecdhP256 = createEcdh({
  algorithm: { name: 'ECDH', namedCurve: 'P-256' },
  publicKeyLength: 64,
  sharedSecretLength: 32,
  rawPrefix: UNCOMPRESSED_POINT,
})

/** ECDH with curve P-384. The shared secret is the x-coordinate (RFC 8422 §5.10). */
export const ecdhP384 = createEcdh({
  algorithm: { name: 'ECDH', namedCurve: 'P-384' },
  publicKeyLength: 96,
  sharedSecretLength: 48,
  rawPrefix: UNCOMPRESSED_POINT,
})

/** ECDH with curve 25519 (RFC 7748). */
export const x25519 = createEcdh({
  algorithm: { name: 'X25519' },
  publicKeyLength: 32,
  sharedSecretLength: 32,
  rawPrefix: new Uint8Array(0),
})
