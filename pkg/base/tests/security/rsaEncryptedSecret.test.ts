/**
 * Secrets in the RsaEncryptedSecret format (OPC 10000-4 §7.40.2.4). The expected layout is decoded
 * with `node:crypto`, independently of the code under test.
 */
import {
  constants,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  privateDecrypt,
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'

import 'reflect-metadata'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import { encryptRsaSecret } from '../../src/security/rsaEncryptedSecret'
import { securityPolicyBasic256Sha256 as policy } from '../../src/security/securityPolicyBasic256Sha256'
import { securityPolicyNone } from '../../src/security/securityPolicyNone'

const SIGNATURE_LENGTH = 32
const RSA_BLOCK_SIZE = 256
const serverNonce = Uint8Array.from({ length: 32 }, (_, index) => 200 - index)

let certificate: Uint8Array
let privateKey: KeyObject

beforeAll(async () => {
  const { certificateDer, keyPair } = await generateSelfSignedCertificate({
    applicationUri: 'urn:test:server',
    commonName: 'server',
  })
  certificate = certificateDer
  privateKey = createPrivateKey({
    key: Buffer.from(await exportPrivateKeyPkcs8(keyPair.privateKey)),
    format: 'der',
    type: 'pkcs8',
  })
}, 30_000)

/** Reads consecutive little-endian fields. */
class FieldReader {
  position = 0
  private readonly view: Buffer

  constructor(data: Uint8Array) {
    this.view = Buffer.from(data)
  }

  bytes(length: number): Buffer {
    this.position += length
    return this.view.subarray(this.position - length, this.position)
  }

  byteString(): Buffer {
    return this.bytes(this.bytes(4).readInt32LE())
  }
}

function decryptRsa(cipherText: Uint8Array): Buffer {
  expect(cipherText).toHaveLength(RSA_BLOCK_SIZE)
  return privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    cipherText,
  )
}

/** Decodes and validates an RsaEncryptedSecret as described in OPC 10000-4 §7.40.2.3. */
function decodeRsaSecret(encoded: Uint8Array) {
  const reader = new FieldReader(encoded)
  // Four-byte NodeId i=17545 and EncodingMask 1.
  expect([...reader.bytes(5)]).toEqual([0x01, 0x00, 0x89, 0x44, 0x01])
  expect(reader.bytes(4).readInt32LE()).toBe(encoded.length - reader.position)
  expect(reader.byteString().toString()).toBe(policy.uri)
  expect(reader.byteString()).toEqual(createHash('sha1').update(certificate).digest())
  const ticks = reader.bytes(8).readBigInt64LE()
  const signingTime = new Date(Number(ticks / 10_000n - 11_644_473_600_000n))

  const encryptedKeyData = reader.bytes(reader.bytes(2).readUInt16LE())
  const keyReader = new FieldReader(decryptRsa(encryptedKeyData))
  const signingKey = keyReader.byteString()
  const encryptingKey = keyReader.byteString()
  const iv = keyReader.byteString()
  expect([signingKey.length, encryptingKey.length, iv.length]).toEqual([32, 32, 16])
  expect(keyReader.position).toBe(3 * 4 + 32 + 32 + 16)

  const signatureStart = encoded.length - SIGNATURE_LENGTH
  const signature = createHmac('sha256', signingKey)
    .update(encoded.subarray(0, signatureStart))
    .digest()
  expect(Buffer.from(encoded.subarray(signatureStart))).toEqual(signature)

  const decipher = createDecipheriv('aes-256-cbc', encryptingKey, iv).setAutoPadding(false)
  const payload = Buffer.concat([
    decipher.update(encoded.subarray(reader.position, signatureStart)),
    decipher.final(),
  ])
  const payloadReader = new FieldReader(payload)
  const nonce = payloadReader.byteString()
  const secret = payloadReader.byteString()
  const padding = payloadReader.bytes(payload.length - payloadReader.position - 2)
  expect(payloadReader.bytes(2).readUInt16LE()).toBe(padding.length)
  expect([...padding]).toEqual(Array.from(padding, () => padding.length & 0xff))
  return { signingTime, signingKey, encryptingKey, iv, nonce, secret, padding }
}

describe('encryptRsaSecret (OPC 10000-4 §7.40.2.4)', () => {
  it('protects a secret so that only the server can read it', async () => {
    const secret = new TextEncoder().encode('ä secret token')
    const before = Date.now()

    const encoded = await encryptRsaSecret(policy, certificate, secret, serverNonce)

    const decoded = decodeRsaSecret(encoded)
    expect(new Uint8Array(decoded.secret)).toEqual(secret)
    expect(new Uint8Array(decoded.nonce)).toEqual(serverNonce)
    expect(decoded.signingTime.getTime()).toBeGreaterThanOrEqual(before)
    expect(decoded.signingTime.getTime()).toBeLessThanOrEqual(Date.now())
    expect(Buffer.from(encoded).includes(Buffer.from(secret))).toBe(false)
  })

  it('pads every length to full blocks', async () => {
    const paddings = new Set<number>()
    for (let length = 0; length <= 32; length++) {
      const secret = new Uint8Array(length).fill(7)
      const encoded = await encryptRsaSecret(policy, certificate, secret, serverNonce)
      const { secret: decoded, padding } = decodeRsaSecret(encoded)
      expect(new Uint8Array(decoded)).toEqual(secret)
      paddings.add(padding.length)
    }
    expect(paddings.size).toBe(16)
  })

  it('protects secrets that exceed the initial size of a BinaryWriter without logging', async () => {
    const log = vi.spyOn(console, 'log')
    const secret = Uint8Array.from({ length: 16_000 }, (_, index) => index % 251)
    try {
      const encoded = await encryptRsaSecret(policy, certificate, secret, serverNonce)
      expect(new Uint8Array(decodeRsaSecret(encoded).secret)).toEqual(secret)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })

  it('uses new keys each time', async () => {
    const secret = new Uint8Array(8)
    const [first, second] = await Promise.all(
      [1, 2].map(() => encryptRsaSecret(policy, certificate, secret, serverNonce)),
    ).then((results) => results.map(decodeRsaSecret))

    expect(first.signingKey).not.toEqual(second.signingKey)
    expect(first.encryptingKey).not.toEqual(second.encryptingKey)
    expect(first.iv).not.toEqual(second.iv)
    expect(first.signingKey).not.toEqual(first.encryptingKey)
  })

  it('never returns a secret in clear text for a policy without encryption', async () => {
    await expect(
      encryptRsaSecret(securityPolicyNone, certificate, new Uint8Array(8), serverNonce),
    ).rejects.toThrow('does not encrypt')
  })
})
