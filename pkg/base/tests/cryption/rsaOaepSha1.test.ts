/**
 * RSA-OAEP-SHA1 asymmetric encryption, checked against `node:crypto` as an
 * independent reference implementation.
 */
import {
  constants,
  createPrivateKey,
  privateDecrypt,
  publicEncrypt,
  X509Certificate,
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'

import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import { rsaOaepSha1 } from '../../src/cryption/rsaOaep'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'
import { StatusCode } from '../../src/types/statusCode'

const {
  uri: RSA_OAEP_SHA1_URI,
  decrypt: decryptRsaOaepSha1,
  encrypt: encryptRsaOaepSha1,
  getCipherTextBlockSize: getRsaOaepSha1CipherTextBlockSize,
  getPlainTextBlockSize: getRsaOaepSha1PlainTextBlockSize,
  importPrivateKey: importRsaOaepSha1PrivateKey,
  importPublicKey: importRsaOaepSha1PublicKey,
} = rsaOaepSha1

const CIPHER_BLOCK_SIZE = 256
const PLAIN_BLOCK_SIZE = 214

type KeyMaterial = {
  certificateDer: Uint8Array
  publicKey: CryptoKey
  privateKey: CryptoKey
  nodePublicKey: KeyObject
  nodePrivateKey: KeyObject
}

async function generateKeyMaterial(): Promise<KeyMaterial> {
  const { certificateDer, keyPair } = await generateSelfSignedCertificate({
    applicationUri: 'urn:opcjs:test',
    commonName: 'opcjs test',
  })
  const pkcs8Der = await exportPrivateKeyPkcs8(keyPair.privateKey)

  return {
    certificateDer,
    publicKey: await importRsaOaepSha1PublicKey(certificateDer),
    privateKey: await importRsaOaepSha1PrivateKey(pkcs8Der),
    nodePublicKey: new X509Certificate(certificateDer).publicKey,
    nodePrivateKey: createPrivateKey({
      key: Buffer.from(pkcs8Der),
      format: 'der',
      type: 'pkcs8',
    }),
  }
}

function fakeKey(modulusLength: number): CryptoKey {
  return {
    type: 'public',
    usages: ['encrypt'],
    algorithm: { name: 'RSA-OAEP', hash: { name: 'SHA-1' }, modulusLength },
  } as unknown as CryptoKey
}

function testData(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 7 + 3) % 256)
}

/** Places `data` in the middle of a larger buffer, yielding a view with a non-zero byteOffset. */
function asOffsetView(data: Uint8Array): Uint8Array {
  const buffer = new Uint8Array(data.length + 10).fill(0xaa)
  buffer.set(data, 5)
  return buffer.subarray(5, 5 + data.length)
}

function nodeEncrypt(
  key: KeyObject,
  plainText: Uint8Array,
  oaepHash = 'sha1',
  oaepLabel?: Uint8Array,
): Uint8Array {
  return new Uint8Array(
    publicEncrypt(
      { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash, oaepLabel },
      plainText,
    ),
  )
}

function nodeDecryptBlocks(key: KeyObject, cipherText: Uint8Array): Uint8Array {
  const blocks: Buffer[] = []
  for (let offset = 0; offset < cipherText.length; offset += CIPHER_BLOCK_SIZE) {
    blocks.push(
      privateDecrypt(
        { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
        cipherText.subarray(offset, offset + CIPHER_BLOCK_SIZE),
      ),
    )
  }
  return new Uint8Array(Buffer.concat(blocks))
}

function nodeEncryptBlocks(key: KeyObject, plainText: Uint8Array): Uint8Array {
  const blocks: Uint8Array[] = []
  let offset = 0
  do {
    blocks.push(nodeEncrypt(key, plainText.subarray(offset, offset + PLAIN_BLOCK_SIZE)))
    offset += PLAIN_BLOCK_SIZE
  } while (offset < plainText.length)
  return new Uint8Array(Buffer.concat(blocks))
}

let own: KeyMaterial
let other: KeyMaterial

beforeAll(async () => {
  own = await generateKeyMaterial()
  other = await generateKeyMaterial()
}, 30_000)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RSA-OAEP-SHA1 - algorithm properties', () => {
  it('exposes the XML encryption URI', () => {
    expect(RSA_OAEP_SHA1_URI).toBe('http://www.w3.org/2001/04/xmlenc#rsa-oaep')
  })

  it('reports the block sizes of a 2048 bit key', () => {
    for (const key of [own.publicKey, own.privateKey]) {
      expect(getRsaOaepSha1CipherTextBlockSize(key)).toBe(256)
      expect(getRsaOaepSha1PlainTextBlockSize(key)).toBe(214)
    }
  })

  it('reports the block sizes of a 3072 bit key', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 3072,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      false,
      ['encrypt', 'decrypt'],
    )) as CryptoKeyPair

    expect(getRsaOaepSha1CipherTextBlockSize(keyPair.publicKey)).toBe(384)
    expect(getRsaOaepSha1PlainTextBlockSize(keyPair.publicKey)).toBe(342)
  }, 30_000)

  it('rounds a modulus length that is not a multiple of 8 up to whole bytes', () => {
    expect(getRsaOaepSha1CipherTextBlockSize(fakeKey(2049))).toBe(257)
    expect(getRsaOaepSha1PlainTextBlockSize(fakeKey(2049))).toBe(215)
  })

  it('rejects a modulus that leaves no room for plaintext', async () => {
    expect(getRsaOaepSha1PlainTextBlockSize(fakeKey(344))).toBe(1)
    expect(() => getRsaOaepSha1PlainTextBlockSize(fakeKey(336))).toThrow(RangeError)
    expect(() => getRsaOaepSha1PlainTextBlockSize(fakeKey(128))).toThrow(RangeError)
    await expect(encryptRsaOaepSha1(fakeKey(336), testData(1))).rejects.toThrow(RangeError)
  })
})

describe('RSA-OAEP-SHA1 - encryption and decryption', () => {
  it('produces ciphertext that node:crypto decrypts block by block', async () => {
    const plainText = testData(500)

    const cipherText = await encryptRsaOaepSha1(own.publicKey, plainText)

    expect(nodeDecryptBlocks(own.nodePrivateKey, cipherText)).toEqual(plainText)
  })

  it('decrypts ciphertext produced by node:crypto', async () => {
    const plainText = testData(500)
    const cipherText = nodeEncryptBlocks(own.nodePublicKey, plainText)

    await expect(decryptRsaOaepSha1(own.privateKey, cipherText)).resolves.toEqual(plainText)
  })

  it.each([
    [0, 1],
    [1, 1],
    [214, 1],
    [215, 2],
    [428, 2],
    [1000, 5],
  ])('round-trips %i bytes using %i block(s)', async (length, blockCount) => {
    const plainText = testData(length)

    const cipherText = await encryptRsaOaepSha1(own.publicKey, plainText)
    const decrypted = await decryptRsaOaepSha1(own.privateKey, cipherText)

    expect(cipherText.length).toBe(blockCount * CIPHER_BLOCK_SIZE)
    expect(decrypted).toEqual(plainText)
    expect(decrypted.buffer.byteLength).toBe(length)
  })

  it('produces different ciphertext each time', async () => {
    const plainText = testData(32)

    const first = await encryptRsaOaepSha1(own.publicKey, plainText)
    const second = await encryptRsaOaepSha1(own.publicKey, plainText)

    expect(first).not.toEqual(second)
  })

  it('encrypts input that is a view with a non-zero byteOffset', async () => {
    const plainText = testData(300)

    const cipherText = await encryptRsaOaepSha1(own.publicKey, asOffsetView(plainText))

    expect(nodeDecryptBlocks(own.nodePrivateKey, cipherText)).toEqual(plainText)
  })

  it('decrypts input that is a view with a non-zero byteOffset', async () => {
    const plainText = testData(300)
    const cipherText = asOffsetView(nodeEncryptBlocks(own.nodePublicKey, plainText))

    await expect(decryptRsaOaepSha1(own.privateKey, cipherText)).resolves.toEqual(plainText)
  })
})

describe('RSA-OAEP-SHA1 - decryption failures', () => {
  async function expectSecurityChecksFailed(
    privateKey: CryptoKey,
    cipherText: Uint8Array,
  ): Promise<void> {
    const error: unknown = await decryptRsaOaepSha1(privateKey, cipherText).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(SecurityChecksFailedError)
    const failure = error as SecurityChecksFailedError
    expect(failure.name).toBe('SecurityChecksFailedError')
    expect(failure.statusCode).toBe(StatusCode.BadSecurityChecksFailed)
    expect(failure.message).toBe(new SecurityChecksFailedError().message)
    expect(failure.cause).toBeUndefined()
    expect('cause' in failure).toBe(false)
  }

  function tamper(cipherText: Uint8Array, index: number): Uint8Array {
    const tampered = cipherText.slice()
    tampered[index] = (tampered[index] ?? 0) ^ 0x01
    return tampered
  }

  it.each([0, 1, 255, 257, 511])(
    'rejects ciphertext of length %i before any RSA operation',
    async (length) => {
      const decrypt = vi.spyOn(crypto.subtle, 'decrypt')

      await expectSecurityChecksFailed(own.privateKey, new Uint8Array(length))

      expect(decrypt).not.toHaveBeenCalled()
    },
  )

  it('rejects a tampered first block without processing further blocks', async () => {
    const cipherText = await encryptRsaOaepSha1(own.publicKey, testData(500))
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt')

    await expectSecurityChecksFailed(own.privateKey, tamper(cipherText, 100))

    expect(decrypt).toHaveBeenCalledTimes(1)
  })

  it('rejects a tampered last block', async () => {
    const cipherText = await encryptRsaOaepSha1(own.publicKey, testData(500))

    await expectSecurityChecksFailed(own.privateKey, tamper(cipherText, cipherText.length - 1))
  })

  it('rejects the wrong private key', async () => {
    const cipherText = await encryptRsaOaepSha1(own.publicKey, testData(32))

    await expectSecurityChecksFailed(other.privateKey, cipherText)
  })

  it('rejects ciphertext made with SHA-256', async () => {
    const cipherText = nodeEncrypt(own.nodePublicKey, testData(32), 'sha256')

    await expectSecurityChecksFailed(own.privateKey, cipherText)
  })

  it('rejects ciphertext made with a non-empty label', async () => {
    const cipherText = nodeEncrypt(own.nodePublicKey, testData(32), 'sha1', testData(4))

    await expectSecurityChecksFailed(own.privateKey, cipherText)
  })
})

describe('RSA-OAEP-SHA1 - keys', () => {
  async function generateKeyPair(name: string, hash: string): Promise<CryptoKeyPair> {
    const usages: KeyUsage[] = name === 'RSA-OAEP' ? ['encrypt', 'decrypt'] : ['sign', 'verify']
    return (await crypto.subtle.generateKey(
      { name, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash },
      false,
      usages,
    )) as CryptoKeyPair
  }

  it.each([
    ['RSA-OAEP', 'SHA-256'],
    ['RSASSA-PKCS1-v1_5', 'SHA-1'],
  ])('rejects a %s key with %s', async (name, hash) => {
    const { publicKey, privateKey } = await generateKeyPair(name, hash)

    expect(() => getRsaOaepSha1CipherTextBlockSize(publicKey)).toThrow(TypeError)
    expect(() => getRsaOaepSha1PlainTextBlockSize(publicKey)).toThrow(TypeError)
    await expect(encryptRsaOaepSha1(publicKey, testData(1))).rejects.toThrow(TypeError)
    await expect(decryptRsaOaepSha1(privateKey, new Uint8Array(256))).rejects.toThrow(TypeError)
  }, 30_000)

  it('rejects public and private keys that are swapped', async () => {
    await expect(encryptRsaOaepSha1(own.privateKey, testData(1))).rejects.toThrow(TypeError)
    await expect(decryptRsaOaepSha1(own.publicKey, new Uint8Array(256))).rejects.toThrow(TypeError)
  })

  it('rejects a private key that lacks the decrypt usage', async () => {
    const { privateKey } = await crypto.subtle.generateKey(
      {
        name: 'RSA-OAEP',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      false,
      ['wrapKey', 'unwrapKey'],
    )

    await expect(decryptRsaOaepSha1(privateKey, new Uint8Array(256))).rejects.toThrow(TypeError)
  }, 30_000)

  it('imports the private key as non-extractable', async () => {
    expect(own.privateKey.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('pkcs8', own.privateKey)).rejects.toThrow()
  })

  it('rejects bytes that are not a certificate or not a private key', async () => {
    await expect(importRsaOaepSha1PublicKey(testData(64))).rejects.toThrow()
    await expect(importRsaOaepSha1PrivateKey(testData(64))).rejects.toThrow()
  })

  it('rejects a certificate with an EC key', async () => {
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
    const keys = (await crypto.subtle.generateKey(algorithm, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
      name: 'CN=opcjs ec test',
      signingAlgorithm: algorithm,
      keys,
    })

    await expect(importRsaOaepSha1PublicKey(new Uint8Array(certificate.rawData))).rejects.toThrow()
  })
})
