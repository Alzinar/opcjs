/** Primitives of the SecurityPolicies with ephemeral keys, checked against node:crypto and RFCs. */
import {
  createCipheriv,
  createDiffieHellman,
  createECDH,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  sign as nodeSign,
  verify as nodeVerify,
  X509Certificate,
} from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import type { CertificateKeyType } from '../../src/certificates/certificateKeyType'
import { AesGcmKey } from '../../src/cryption/aesGcmKey'
import { ecdhP256, ecdhP384, x25519 } from '../../src/cryption/ecdh'
import { ffdhe3072 } from '../../src/cryption/ffdhe3072'
import { deriveHkdf } from '../../src/cryption/hkdf'
import { InvalidPublicKeyError } from '../../src/cryption/keyExchange'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'
import {
  ecdsaP256Sha256,
  ecdsaP384Sha384,
  ed25519,
} from '../../src/cryption/signatureAlgorithms'
import { bigIntToBytes, bytesToBigInt } from '../../src/utils/bigInt'

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

function random(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

describe('HKDF', () => {
  it('matches node:crypto', async () => {
    for (const [hash, nodeHash] of [['SHA-256', 'sha256'], ['SHA-384', 'sha384']] as const) {
      const [secret, salt] = [random(48), random(78)]
      for (const length of [28, 44]) {
        const expected = new Uint8Array(hkdfSync(nodeHash, secret, salt, salt, length))
        expect(await deriveHkdf(hash, secret, salt, length)).toEqual(expected)
      }
    }
  })
})

describe('AES-GCM', () => {
  it.each([16, 32])('masks the IV with token and sequence number (key of %i bytes)', async (length) => {
    const [rawKey, iv, header, plain] = [random(length), random(12), random(16), random(50)]
    const key = await AesGcmKey.import(rawKey, iv)

    const sealed = await key.seal(header, plain, { tokenId: 0x80000001, lastSequenceNumber: 0xfffffffe })

    const mask = Buffer.alloc(12)
    mask.writeUInt32LE(0x80000001, 0)
    mask.writeUInt32LE(0xfffffffe, 4)
    const cipher = createCipheriv(length === 16 ? 'aes-128-gcm' : 'aes-256-gcm', rawKey, iv.map((byte, i) => byte ^ mask[i]))
    cipher.setAAD(header)
    const expected = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    expect(new Uint8Array(expected)).toEqual(sealed)
  })

  it('rejects data that was changed or moved', async () => {
    const key = await AesGcmKey.import(random(16), random(12))
    const position = { tokenId: 1, lastSequenceNumber: 5 }
    const header = random(16)
    const sealed = await key.seal(header, random(20), position)

    expect(await key.open(header, sealed, position)).toHaveLength(20)
    for (const attempt of [
      () => key.open(header, sealed, { ...position, lastSequenceNumber: 6 }),
      () => key.open(header, sealed, { ...position, tokenId: 2 }),
      () => key.open(random(16), sealed, position),
      () => key.open(header, sealed.subarray(0, 10), position),
    ]) {
      await expect(attempt()).rejects.toThrow(SecurityChecksFailedError)
    }
  })
})

describe('ECDSA and Ed25519', () => {
  it.each([
    ['nistP256', ecdsaP256Sha256, 'sha256', 64],
    ['nistP384', ecdsaP384Sha384, 'sha384', 96],
    ['curve25519', ed25519, null, 64],
  ] as const)('interoperates with node:crypto (%s)', async (keyType: CertificateKeyType, algorithm, hash, length) => {
    const { certificateDer, keyPair } = await generateSelfSignedCertificate(
      { applicationUri: 'urn:opcjs:test', commonName: 'test' },
      keyType,
    )
    const pkcs8 = await exportPrivateKeyPkcs8(keyPair.privateKey)
    const privateKey = await algorithm.importPrivateKey(pkcs8)
    const publicKey = await algorithm.importPublicKey(certificateDer)
    const nodePublicKey = new X509Certificate(certificateDer).publicKey
    const nodePrivateKey = createPrivateKey({ key: Buffer.from(pkcs8), format: 'der', type: 'pkcs8' })
    const data = random(300)

    const signature = await algorithm.sign(privateKey, data)

    expect(signature).toHaveLength(length)
    expect(algorithm.getSignatureLength(privateKey)).toBe(length)
    expect(nodeVerify(hash, data, { key: nodePublicKey, dsaEncoding: 'ieee-p1363' }, signature)).toBe(true)
    const nodeSignature = nodeSign(hash, data, { key: nodePrivateKey, dsaEncoding: 'ieee-p1363' })
    expect(await algorithm.verify(publicKey, data, new Uint8Array(nodeSignature))).toBe(true)
    expect(await algorithm.verify(publicKey, random(300), signature)).toBe(false)
  })
})

describe.each([
  ['P-256', ecdhP256, 'prime256v1', 64],
  ['P-384', ecdhP384, 'secp384r1', 96],
] as const)('ECDH with %s', (_name, algorithm, nodeCurve, length) => {
  it('exchanges coordinates and yields the x-coordinate', async () => {
    const pair = await algorithm.generateKeyPair()
    const node = createECDH(nodeCurve)
    const nodePublicKey = new Uint8Array(node.generateKeys())

    expect(pair.publicKey).toHaveLength(length)
    expect(algorithm.publicKeyLength).toBe(length)
    const secret = await pair.deriveSharedSecret(nodePublicKey.slice(1))
    const expected = node.computeSecret(Buffer.concat([Buffer.of(4), pair.publicKey]))
    expect(secret).toEqual(new Uint8Array(expected))
  })

  it('rejects points that are not on the curve, and wrong lengths', async () => {
    const pair = await algorithm.generateKeyPair()
    for (const key of [new Uint8Array(length), new Uint8Array(length).fill(1), new Uint8Array(length + 1), new Uint8Array(0)]) {
      await expect(pair.deriveSharedSecret(key)).rejects.toThrow(InvalidPublicKeyError)
    }
  })
})

describe('X25519', () => {
  it('interoperates with node:crypto', async () => {
    const pair = await x25519.generateKeyPair()
    const node = generateKeyPairSync('x25519')
    const nodePublicKey = new Uint8Array(node.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))

    expect(pair.publicKey).toHaveLength(32)
    const spkiPrefix = node.publicKey.export({ format: 'der', type: 'spki' }).subarray(0, -32)
    const ownKey = createPublicKey({ key: Buffer.concat([spkiPrefix, pair.publicKey]), format: 'der', type: 'spki' })
    expect(await pair.deriveSharedSecret(nodePublicKey)).toEqual(
      new Uint8Array(diffieHellman({ privateKey: node.privateKey, publicKey: ownKey })),
    )
  })

  it('rejects points of small order', async () => {
    const pair = await x25519.generateKeyPair()
    const one = new Uint8Array(32)
    one[0] = 1
    for (const key of [
      new Uint8Array(32),
      one,
      fromHex('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800'),
      new Uint8Array(31),
    ]) {
      await expect(pair.deriveSharedSecret(key)).rejects.toThrow(InvalidPublicKeyError)
    }
  })
})

describe('ffdhe3072', () => {
  /** p = 2^3072 - 2^3008 + ([2^2942 * e] + 2625351) * 2^64 - 1 (RFC 7919 §A.2). */
  function calculatePrime(): bigint {
    const guardBits = 64n
    let e = 0n
    let term = 1n << (2942n + guardBits)
    for (let divisor = 1n; term > 0n; divisor++) {
      e += term
      term /= divisor
    }
    return (1n << 3072n) - (1n << 3008n) + (((e >> guardBits) + 2625351n) << 64n) - 1n
  }

  it('interoperates with node:crypto and the prime of RFC 7919', async () => {
    const node = createDiffieHellman(Buffer.from(bigIntToBytes(calculatePrime(), 384)), 2)
    const nodePublicKey = bigIntToBytes(bytesToBigInt(new Uint8Array(node.generateKeys())), 384)
    const pair = await ffdhe3072.generateKeyPair()

    expect(pair.publicKey).toHaveLength(384)
    const expected = bytesToBigInt(new Uint8Array(node.computeSecret(pair.publicKey)))
    expect(await pair.deriveSharedSecret(nodePublicKey)).toEqual(bigIntToBytes(expected, 384))
  })

  it('creates a new key pair every time, and both sides agree', async () => {
    const [a, b] = [await ffdhe3072.generateKeyPair(), await ffdhe3072.generateKeyPair()]
    expect(a.publicKey).not.toEqual(b.publicKey)
    expect(await a.deriveSharedSecret(b.publicKey)).toEqual(await b.deriveSharedSecret(a.publicKey))
  })

  it('rejects public keys outside of 2 to p - 2 (RFC 7919 §5.1)', async () => {
    const prime = calculatePrime()
    const pair = await ffdhe3072.generateKeyPair()
    for (const value of [0n, 1n, prime - 1n, prime, prime + 1n, (1n << 3072n) - 1n]) {
      await expect(pair.deriveSharedSecret(bigIntToBytes(value, 384))).rejects.toThrow(InvalidPublicKeyError)
    }
    await expect(pair.deriveSharedSecret(new Uint8Array(383).fill(1))).rejects.toThrow(InvalidPublicKeyError)
    await expect(pair.deriveSharedSecret(bigIntToBytes(prime - 2n, 384))).resolves.toHaveLength(384)
  })
})

describe('bigIntToBytes', () => {
  it('pads with zeros and refuses values that do not fit', () => {
    expect(bigIntToBytes(258n, 4)).toEqual(Uint8Array.of(0, 0, 1, 2))
    expect(bytesToBigInt(Uint8Array.of(0, 0, 1, 2))).toBe(258n)
    expect(bytesToBigInt(new Uint8Array(0))).toBe(0n)
    expect(() => bigIntToBytes(65536n, 2)).toThrow(RangeError)
    expect(() => bigIntToBytes(-1n, 2)).toThrow(RangeError)
  })
})
