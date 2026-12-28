/** SecurityPolicy Basic256Sha256, conformance unit by conformance unit. */
import 'reflect-metadata'
import { createDecipheriv, createHmac } from 'node:crypto'

import * as x509 from '@peculiar/x509'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  certificateMatchesHostName,
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
  splitCertificateChain,
} from '../../src/certificates/certificateCrypto'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'
import { MessageSecurityModeEnum } from '../../src/schema/enums'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { CertificatePolicyError } from '../../src/security/certificatePolicyError'
import { securityPolicyBasic256Sha256 as policy } from '../../src/security/securityPolicyBasic256Sha256'

const HEADER_LENGTH = 16

function sequence(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index % 251)
}

function headers(): Uint8Array {
  return new Uint8Array(HEADER_LENGTH).fill(0x4d)
}

async function createCertificate(modulusLength: number, hash = 'SHA-256') {
  const algorithm = {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash,
  }
  const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    name: 'CN=test',
    signingAlgorithm: algorithm,
    keys,
  })
  return { certificate: new Uint8Array(certificate.rawData), keys }
}

async function createIdentity(modulusLength: number): Promise<ApplicationIdentity> {
  const { certificate, keys } = await createCertificate(modulusLength)
  return createApplicationIdentity(certificate, await exportPrivateKeyPkcs8(keys.privateKey))
}

let client: ApplicationIdentity
let server: ApplicationIdentity

beforeAll(async () => {
  client = await createIdentity(2048)
  server = await createIdentity(3072)
}, 60_000)

describe('Basic256Sha256 - limits', () => {
  it('creates and requires 32 byte nonces', () => {
    expect(policy.createNonce()).toHaveLength(32)
    expect(policy.createNonce()).not.toEqual(policy.createNonce())
    expect(policy.isNonceValid(new Uint8Array(32))).toBe(true)
    expect(policy.isNonceValid(new Uint8Array(31))).toBe(false)
    expect(policy.isNonceValid(null)).toBe(false)
  })

  it('accepts RSA certificates with a SHA-2 signature', async () => {
    for (const hash of ['SHA-256', 'SHA-384', 'SHA-512']) {
      const { certificate } = await createCertificate(2048, hash)
      expect(() => policy.checkCertificate(certificate)).not.toThrow()
    }
  }, 60_000)

  it('rejects short keys and SHA-1 signatures', async () => {
    const shortKey = await createCertificate(1024)
    const sha1 = await createCertificate(2048, 'SHA-1')
    expect(() => policy.checkCertificate(shortKey.certificate)).toThrow(CertificatePolicyError)
    expect(() => policy.checkCertificate(sha1.certificate)).toThrow(CertificatePolicyError)
  }, 60_000)
})

describe('Basic256Sha256 - issuers with other algorithms', () => {
  it('rejects an RSA certificate signed without a separate hash', async () => {
    const { keys } = await createCertificate(2048)
    const issuer = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
    const certificate = await x509.X509CertificateGenerator.create({
      subject: 'CN=test',
      issuer: 'CN=issuer',
      publicKey: keys.publicKey,
      signingKey: (issuer as CryptoKeyPair).privateKey,
      signingAlgorithm: { name: 'Ed25519' } as EcdsaParams,
    })

    expect(() => policy.checkCertificate(new Uint8Array(certificate.rawData))).toThrow(
      CertificatePolicyError,
    )
  })
})

describe('Basic256Sha256 - OpenSecureChannel messages', () => {
  // Different key sizes cover both footer formats: ExtraPaddingSize exists above 2048 bits only.
  it.each([1, 100, 213, 214, 500, 5000])('round-trips %i bytes in both directions', async (length) => {
    const clientSecurity = await policy.createAsymmetricSecurity(client, server.certificate)
    const serverSecurity = await policy.createAsymmetricSecurity(server, client.certificate)
    const payload = sequence(length)

    for (const [sender, receiver] of [
      [clientSecurity, serverSecurity],
      [serverSecurity, clientSecurity],
    ] as const) {
      const chunk = await sender.secure(headers(), payload)
      expect(new DataView(chunk.buffer, chunk.byteOffset).getUint32(4, true)).toBe(chunk.length)
      expect(await receiver.open(chunk, HEADER_LENGTH)).toEqual(payload)
    }
  })

  it('rejects messages that a third party signed', async () => {
    const attacker = await createIdentity(2048)
    const attackerSecurity = await policy.createAsymmetricSecurity(attacker, server.certificate)
    const serverSecurity = await policy.createAsymmetricSecurity(server, client.certificate)

    const chunk = await attackerSecurity.secure(headers(), sequence(100))

    await expect(serverSecurity.open(chunk, HEADER_LENGTH)).rejects.toThrow(
      SecurityChecksFailedError,
    )
  }, 60_000)
})

describe('Basic256Sha256 - symmetric messages', () => {
  const clientNonce = new Uint8Array(32).fill(1)
  const serverNonce = new Uint8Array(32).fill(2)

  function createPair(mode: MessageSecurityModeEnum) {
    return Promise.all([
      policy.createSymmetricSecurity(mode, clientNonce, serverNonce),
      policy.createSymmetricSecurity(mode, serverNonce, clientNonce),
    ])
  }

  const modes = [MessageSecurityModeEnum.Sign, MessageSecurityModeEnum.SignAndEncrypt]

  it.each(modes)('round-trips every padding length in mode %i', async (mode) => {
    const [clientSecurity, serverSecurity] = await createPair(mode)
    for (let length = 8; length < 42; length++) {
      const chunk = await clientSecurity.secure(headers(), sequence(length))
      expect(await serverSecurity.open(chunk, HEADER_LENGTH)).toEqual(sequence(length))
      // Keys differ by direction, so a message cannot be reflected to its sender.
      await expect(clientSecurity.open(chunk, HEADER_LENGTH)).rejects.toThrow(
        SecurityChecksFailedError,
      )
    }
  })

  it.each(modes)('detects a change of any byte in mode %i', async (mode) => {
    const [clientSecurity, serverSecurity] = await createPair(mode)
    const chunk = await clientSecurity.secure(headers(), sequence(20))
    for (let index = 0; index < chunk.length; index++) {
      const tampered = chunk.slice()
      tampered[index] = (tampered[index] ?? 0) ^ 1
      await expect(serverSecurity.open(tampered, HEADER_LENGTH)).rejects.toThrow(
        SecurityChecksFailedError,
      )
    }
  })

  it.each(modes)('rejects truncated chunks in mode %i', async (mode) => {
    const [clientSecurity, serverSecurity] = await createPair(mode)
    const chunk = await clientSecurity.secure(headers(), sequence(20))
    for (let length = HEADER_LENGTH; length < chunk.length; length++) {
      await expect(serverSecurity.open(chunk.slice(0, length), HEADER_LENGTH)).rejects.toThrow(
        SecurityChecksFailedError,
      )
    }
  })

  it.each(modes)('fills a chunk of the maximum size completely in mode %i', async (mode) => {
    const [clientSecurity] = await createPair(mode)
    const maxLength = clientSecurity.getMaxPayloadLength(8208, HEADER_LENGTH)

    expect(await clientSecurity.secure(headers(), sequence(maxLength))).toHaveLength(8208)
    expect(
      (await clientSecurity.secure(headers(), sequence(maxLength + 1))).length,
    ).toBeGreaterThan(8208)
  })

  it('derives keys, pads and signs as specified (checked with node:crypto)', async () => {
    const [clientSecurity] = await createPair(MessageSecurityModeEnum.SignAndEncrypt)
    const payload = sequence(20)
    const chunk = await clientSecurity.secure(headers(), payload)

    // ClientSigningKey, ClientEncryptingKey, ClientInitializationVector: secret is the
    // ServerNonce, seed is the ClientNonce (OPC 10000-6 §6.7.6, Table 66).
    const hmac = (key: Uint8Array, ...data: Uint8Array[]) =>
      createHmac('sha256', key).update(Buffer.concat(data)).digest()
    const keyData: Buffer[] = []
    let a: Uint8Array = clientNonce
    for (let i = 0; i < 3; i++) {
      a = hmac(serverNonce, a)
      keyData.push(hmac(serverNonce, a, clientNonce))
    }
    const keys = Buffer.concat(keyData)
    const decipher = createDecipheriv('aes-256-cbc', keys.subarray(32, 64), keys.subarray(64, 80))
    decipher.setAutoPadding(false)
    const plain = Buffer.concat([decipher.update(chunk.subarray(HEADER_LENGTH)), decipher.final()])

    // 20 payload + 1 PaddingSize + 11 padding + 32 signature = 64 bytes.
    expect(plain).toHaveLength(64)
    expect(new Uint8Array(plain.subarray(0, 20))).toEqual(payload)
    expect([...plain.subarray(20, 32)]).toEqual(new Array(12).fill(11))
    expect(plain.subarray(32)).toEqual(
      hmac(keys.subarray(0, 32), chunk.subarray(0, HEADER_LENGTH), plain.subarray(0, 32)),
    )
  })

  it('leaves the payload readable in mode Sign', async () => {
    const [clientSecurity] = await createPair(MessageSecurityModeEnum.Sign)
    const chunk = await clientSecurity.secure(headers(), sequence(20))
    expect(chunk.slice(HEADER_LENGTH, HEADER_LENGTH + 20)).toEqual(sequence(20))
    expect(chunk).toHaveLength(HEADER_LENGTH + 20 + 32)
  })

  it('refuses SecurityMode None', async () => {
    await expect(createPair(MessageSecurityModeEnum.None)).rejects.toThrow(RangeError)
  })
})

describe('certificateMatchesHostName', () => {
  it('compares DNS names and IP addresses of the certificate', async () => {
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
      name: 'CN=test',
      signingAlgorithm: algorithm,
      keys: await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']),
      extensions: [
        new x509.SubjectAlternativeNameExtension([
          { type: 'dns', value: 'Server.example' },
          { type: 'ip', value: '192.0.2.1' },
          { type: 'ip', value: '::1' },
          { type: 'url', value: 'urn:other' },
        ]),
      ],
    })
    const matches = (url: string): boolean =>
      certificateMatchesHostName(certificate, new URL(url).hostname)

    expect(matches('wss://SERVER.example:4840')).toBe(true)
    expect(matches('wss://192.0.2.1')).toBe(true)
    expect(matches('wss://[::1]:4840')).toBe(true)
    expect(matches('wss://other.example')).toBe(false)
    expect(certificateMatchesHostName(certificate, 'urn:other')).toBe(false)
  })
})

describe('splitCertificateChain', () => {
  it('separates the leaf from appended issuers', async () => {
    const subject = { applicationUri: 'urn:a', commonName: 'a' }
    const a = (await generateSelfSignedCertificate(subject)).certificateDer
    const b = (await generateSelfSignedCertificate(subject)).certificateDer

    expect(splitCertificateChain(new Uint8Array([...a, ...b]))).toEqual([a, b])
    expect(() => splitCertificateChain(a.slice(0, 100))).toThrow()
    expect(() => splitCertificateChain(new Uint8Array(0))).toThrow()
  }, 60_000)
})
