/** Symmetric and signature primitives of Basic256Sha256, checked against `node:crypto`. */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  sign as nodeSign,
  verify as nodeVerify,
  X509Certificate,
  createPrivateKey,
} from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import { decryptAes256Cbc, encryptAes256Cbc, importAes256CbcKey } from '../../src/cryption/aes256Cbc'
import { importHmacSha256Key, signHmacSha256, verifyHmacSha256 } from '../../src/cryption/hmacSha256'
import { derivePSha256 } from '../../src/cryption/pSha256'
import {
  importRsaPkcs15Sha256PublicKey,
  signRsaPkcs15Sha256,
  verifyRsaPkcs15Sha256,
} from '../../src/cryption/rsaPkcs15Sha256'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'

function bytes(length: number): Uint8Array {
  return new Uint8Array(randomBytes(length))
}

describe('AES256-CBC', () => {
  it.each([16, 32, 4096])('matches node:crypto without padding for %i bytes', async (length) => {
    const rawKey = bytes(32)
    const iv = bytes(16)
    const plainText = bytes(length)
    const key = await importAes256CbcKey(rawKey)
    const cipher = createCipheriv('aes-256-cbc', rawKey, iv).setAutoPadding(false)
    const expected = new Uint8Array(Buffer.concat([cipher.update(plainText), cipher.final()]))

    const cipherText = await encryptAes256Cbc(key, iv, plainText)

    expect(cipherText).toEqual(expected)
    expect(await decryptAes256Cbc(key, iv, cipherText)).toEqual(plainText)
    const decipher = createDecipheriv('aes-256-cbc', rawKey, iv).setAutoPadding(false)
    expect(new Uint8Array(Buffer.concat([decipher.update(cipherText), decipher.final()]))).toEqual(
      plainText,
    )
  })

  it.each([0, 15, 17])('rejects ciphertext of %i bytes', async (length) => {
    const key = await importAes256CbcKey(bytes(32))
    await expect(decryptAes256Cbc(key, bytes(16), bytes(length))).rejects.toThrow(
      SecurityChecksFailedError,
    )
  })

  it('refuses to encrypt data that is not a multiple of the block size', async () => {
    const key = await importAes256CbcKey(bytes(32))
    await expect(encryptAes256Cbc(key, bytes(16), bytes(17))).rejects.toThrow(RangeError)
  })

  it('rejects keys that are not 256 bits long', async () => {
    await expect(importAes256CbcKey(bytes(16))).rejects.toThrow(RangeError)
  })
})

describe('HMAC-SHA2-256', () => {
  it('matches node:crypto and detects changes', async () => {
    const rawKey = bytes(32)
    const data = bytes(100)
    const key = await importHmacSha256Key(rawKey)

    const signature = await signHmacSha256(key, data)

    expect(signature).toEqual(new Uint8Array(createHmac('sha256', rawKey).update(data).digest()))
    expect(await verifyHmacSha256(key, data, signature)).toBe(true)
    expect(await verifyHmacSha256(key, bytes(100), signature)).toBe(false)
  })
})

describe('P-SHA2-256', () => {
  it('matches the published P_SHA256 test vector', async () => {
    // https://mailarchive.ietf.org/arch/msg/tls/fzVCzk-z3FShgGJ6DOXqM1ydxms/ (PRF label + seed).
    const secret = Buffer.from('9bbe436ba940f017b17652849a71db35', 'hex')
    const seed = Buffer.concat([
      Buffer.from('test label'),
      Buffer.from('a0ba9f936cda311827a6f796ffd5198c', 'hex'),
    ])
    const expected =
      'e3f229ba727be17b8d122620557cd453c2aab21d07c3d495329b52d4e61edb5a' +
      '6b301791e90d35c9c9a46b4e14baf9af0fa022f7077def17abfd3797c0564bab' +
      '4fbc91666e9def9b97fce34f796789baa48082d122ee42c5a72e5a5110fff701' +
      '87347b66'

    const output = await derivePSha256(new Uint8Array(secret), new Uint8Array(seed), 100)

    expect(Buffer.from(output).toString('hex')).toBe(expected)
  })
})

describe('RSA-PKCS15-SHA2-256', () => {
  it('interoperates with node:crypto in both directions', async () => {
    const { certificateDer, keyPair } = await generateSelfSignedCertificate({
      applicationUri: 'urn:opcjs:test',
      commonName: 'test',
    })
    const pkcs8 = Buffer.from(await exportPrivateKeyPkcs8(keyPair.privateKey))
    const nodePrivateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
    const nodePublicKey = new X509Certificate(certificateDer).publicKey
    const publicKey = await importRsaPkcs15Sha256PublicKey(certificateDer)
    const data = bytes(300)

    const signature = await signRsaPkcs15Sha256(keyPair.privateKey, data)

    expect(nodeVerify('sha256', data, nodePublicKey, signature)).toBe(true)
    const nodeSignature = new Uint8Array(nodeSign('sha256', data, nodePrivateKey))
    expect(await verifyRsaPkcs15Sha256(publicKey, data, nodeSignature)).toBe(true)
    expect(await verifyRsaPkcs15Sha256(publicKey, bytes(300), nodeSignature)).toBe(false)
  })
})
