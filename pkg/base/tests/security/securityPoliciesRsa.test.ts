/** SecurityPolicies Aes128_Sha256_RsaOaep and Aes256_Sha256_RsaPss, checked with node:crypto. */
import 'reflect-metadata'
import {
  constants,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  privateDecrypt,
  verify as nodeVerify,
  X509Certificate,
} from 'node:crypto'

import * as x509 from '@peculiar/x509'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'
import { MessageSecurityModeEnum } from '../../src/schema/enums'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { CertificatePolicyError } from '../../src/security/certificatePolicyError'
import { securityPolicyAes128Sha256RsaOaep } from '../../src/security/securityPolicyAes128Sha256RsaOaep'
import { securityPolicyAes256Sha256RsaPss } from '../../src/security/securityPolicyAes256Sha256RsaPss'
import { findSecurityPolicy } from '../../src/security/securityPolicies'

const HEADER_LENGTH = 16
const { Sign, SignAndEncrypt } = MessageSecurityModeEnum

/** Parameters of the profiles 2058 and 2060, as node:crypto names them. */
const POLICIES = [
  {
    policy: securityPolicyAes128Sha256RsaOaep,
    name: 'Aes128_Sha256_RsaOaep',
    encryptionUri: 'http://www.w3.org/2001/04/xmlenc#rsa-oaep',
    signatureUri: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    oaepHash: 'sha1',
    verification: { padding: constants.RSA_PKCS1_PADDING },
    cipher: 'aes-128-cbc',
    encryptingKeyLength: 16,
  },
  {
    policy: securityPolicyAes256Sha256RsaPss,
    name: 'Aes256_Sha256_RsaPss',
    encryptionUri: 'http://opcfoundation.org/UA/security/rsa-oaep-sha2-256',
    signatureUri: 'http://opcfoundation.org/UA/security/rsa-pss-sha2-256',
    oaepHash: 'sha256',
    verification: { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    cipher: 'aes-256-cbc',
    encryptingKeyLength: 32,
  },
] as const

type TestIdentity = { identity: ApplicationIdentity; pkcs8: Uint8Array }

function sequence(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index % 251)
}

function headers(): Uint8Array {
  return new Uint8Array(HEADER_LENGTH).fill(0x4d)
}

async function createIdentity(modulusLength: number): Promise<TestIdentity> {
  const algorithm = {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  }
  const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    name: 'CN=test',
    signingAlgorithm: algorithm,
    keys,
  })
  const pkcs8 = await exportPrivateKeyPkcs8(keys.privateKey)
  return {
    identity: await createApplicationIdentity(new Uint8Array(certificate.rawData), pkcs8),
    pkcs8,
  }
}

let client: TestIdentity
let server: TestIdentity

beforeAll(async () => {
  client = await createIdentity(2048)
  server = await createIdentity(4096)
}, 120_000)

describe.each(POLICIES)('$name', (parameters) => {
  const { policy } = parameters

  it('has the URIs of its profile', () => {
    expect(policy.uri).toBe(`http://opcfoundation.org/UA/SecurityPolicy#${parameters.name}`)
    expect(policy.asymmetricEncryptionUri).toBe(parameters.encryptionUri)
    expect(policy.asymmetricSignatureUri).toBe(parameters.signatureUri)
    expect(findSecurityPolicy(policy.uri)).toBe(policy)
  })

  it('uses nonces of 32 bytes', () => {
    expect(policy.createNonce()).toHaveLength(32)
    expect(policy.isNonceValid(new Uint8Array(32))).toBe(true)
    expect(policy.isNonceValid(new Uint8Array(64))).toBe(false)
  })

  it('rejects certificates with short RSA keys or elliptic curve keys', async () => {
    const short = await createIdentity(1024)
    const curve = await generateSelfSignedCertificate(
      { applicationUri: 'urn:a', commonName: 'a' },
      'nistP256',
    )

    expect(() => policy.checkCertificate(client.identity.certificate)).not.toThrow()
    expect(() => policy.checkCertificate(short.identity.certificate)).toThrow(CertificatePolicyError)
    expect(() => policy.checkCertificate(curve.certificateDer)).toThrow(CertificatePolicyError)
  })

  // The keys of both sides have different sizes, only one of them needs ExtraPaddingSize.
  it.each([1, 189, 190, 191, 446, 5000])('round-trips OpenSecureChannel messages of %i bytes', async (length) => {
    const clientSecurity = await policy.createAsymmetricSecurity(
      client.identity,
      server.identity.certificate,
    )
    const serverSecurity = await policy.createAsymmetricSecurity(
      server.identity,
      client.identity.certificate,
    )
    for (const [sender, receiver] of [
      [clientSecurity, serverSecurity],
      [serverSecurity, clientSecurity],
    ] as const) {
      const chunk = await sender.secure(headers(), sequence(length))
      expect(await receiver.open(chunk, HEADER_LENGTH)).toEqual(sequence(length))

      const tampered = chunk.slice()
      tampered[tampered.length - 1] ^= 1
      await expect(receiver.open(tampered, HEADER_LENGTH)).rejects.toThrow(SecurityChecksFailedError)
    }
  })

  it('encrypts and signs OpenSecureChannel messages with the algorithms of the profile', async () => {
    const security = await policy.createAsymmetricSecurity(
      client.identity,
      server.identity.certificate,
    )
    const chunk = await security.secure(headers(), sequence(100))

    const key = createPrivateKey({ key: Buffer.from(server.pkcs8), format: 'der', type: 'pkcs8' })
    const plainBlocks: Buffer[] = []
    for (let offset = HEADER_LENGTH; offset < chunk.length; offset += 512) {
      plainBlocks.push(
        privateDecrypt(
          { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: parameters.oaepHash },
          chunk.subarray(offset, offset + 512),
        ),
      )
    }
    const plain = Buffer.concat(plainBlocks)
    expect(new Uint8Array(plain.subarray(0, 100))).toEqual(sequence(100))
    const signature = plain.subarray(plain.length - 256)
    const signedData = Buffer.concat([
      chunk.subarray(0, HEADER_LENGTH),
      plain.subarray(0, plain.length - 256),
    ])
    const publicKey = new X509Certificate(client.identity.certificate).publicKey
    expect(
      nodeVerify('sha256', signedData, { key: publicKey, ...parameters.verification }, signature),
    ).toBe(true)
  })

  it('derives keys, encrypts and signs messages as specified', async () => {
    const clientNonce = new Uint8Array(32).fill(1)
    const serverNonce = new Uint8Array(32).fill(2)
    const security = await policy.createSymmetricSecurity(SignAndEncrypt, clientNonce, serverNonce)
    const chunk = await security.secure(headers(), sequence(20))

    // OPC 10000-6 §6.7.6, Table 66: signing key, encrypting key, initialization vector.
    const hmac = (key: Uint8Array, ...data: Uint8Array[]) =>
      createHmac('sha256', key).update(Buffer.concat(data)).digest()
    const keyData: Buffer[] = []
    let a: Uint8Array = clientNonce
    for (let i = 0; i < 3; i++) {
      a = hmac(serverNonce, a)
      keyData.push(hmac(serverNonce, a, clientNonce))
    }
    const keys = Buffer.concat(keyData)
    const ivOffset = 32 + parameters.encryptingKeyLength
    const decipher = createDecipheriv(
      parameters.cipher,
      keys.subarray(32, ivOffset),
      keys.subarray(ivOffset, ivOffset + 16),
    )
    decipher.setAutoPadding(false)
    const plain = Buffer.concat([decipher.update(chunk.subarray(HEADER_LENGTH)), decipher.final()])

    expect(plain).toHaveLength(64)
    expect(new Uint8Array(plain.subarray(0, 20))).toEqual(sequence(20))
    expect(plain.subarray(32)).toEqual(
      hmac(keys.subarray(0, 32), chunk.subarray(0, HEADER_LENGTH), plain.subarray(0, 32)),
    )
  })

  it.each([Sign, SignAndEncrypt])('secures messages in mode %i in both directions', async (mode) => {
    const [a, b] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)]
    const clientSecurity = await policy.createSymmetricSecurity(mode, a, b)
    const serverSecurity = await policy.createSymmetricSecurity(mode, b, a)

    const chunk = await clientSecurity.secure(headers(), sequence(50))

    expect(await serverSecurity.open(chunk, HEADER_LENGTH)).toEqual(sequence(50))
    await expect(clientSecurity.open(chunk, HEADER_LENGTH)).rejects.toThrow(SecurityChecksFailedError)
  })
})
