/** Decryption of user token secrets by a server (OPC 10000-4 §7.40.2, OPC 10000-6 §6.8.3). */
import 'reflect-metadata'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import type { CertificateKeyType } from '../../src/certificates/certificateKeyType'
import type { EphemeralKeyPair } from '../../src/cryption/keyExchange'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { decryptEccSecret, encryptEccSecret } from '../../src/security/eccEncryptedSecret'
import {
  ECC_ENCRYPTED_SECRET_TYPE_ID,
  encodeSecretPayload,
  getEncryptedSecretTypeId,
  RSA_ENCRYPTED_SECRET_TYPE_ID,
  decodeSecretPayload,
} from '../../src/security/encryptedSecret'
import { decryptRsaSecret, encryptRsaSecret } from '../../src/security/rsaEncryptedSecret'
import { SECURITY_POLICIES } from '../../src/security/securityPolicies'
import type { SecurityPolicy } from '../../src/security/securityPolicy'
import { createSessionNonce } from '../../src/security/sessionSignature'
import { decryptTokenSecret, encryptTokenSecret } from '../../src/security/tokenSecret'

const identities = new Map<string, Promise<ApplicationIdentity>>()

/** Certificates are expensive to create, so each is used by all tests. */
function getIdentity(name: string, keyType: CertificateKeyType): Promise<ApplicationIdentity> {
  const key = `${name} ${keyType}`
  const identity =
    identities.get(key) ??
    generateSelfSignedCertificate({ applicationUri: `urn:test:${name}`, commonName: name }, keyType)
      .then(async ({ certificateDer, keyPair }) =>
        createApplicationIdentity(certificateDer, await exportPrivateKeyPkcs8(keyPair.privateKey)))
  identities.set(key, identity)
  return identity
}

const serverNonce = createSessionNonce()
const secret = new TextEncoder().encode('pässword')

/** Changes one byte. A negative index counts from the end. */
function tamper(data: Uint8Array, index: number): Uint8Array {
  const result = data.slice()
  result[index < 0 ? result.length + index : index] ^= 1
  return result
}

async function expectInvalid(decryption: Promise<Uint8Array>): Promise<void> {
  const error: unknown = await decryption.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(SecurityChecksFailedError)
  // Every reason looks the same, so that nobody can learn from the failures.
  expect((error as Error).message).toBe('Security checks failed.')
  expect(error).not.toHaveProperty('cause')
}

const byUri = (policies: readonly SecurityPolicy[]) =>
  policies.map((policy) => [policy.uri.split('#')[1], policy] as const)

describe.each(byUri(SECURITY_POLICIES.filter((policy) => policy.symmetricAlgorithms)))('%s', (_name, policy) => {
  let server: ApplicationIdentity
  let stranger: ApplicationIdentity

  beforeAll(async () => {
    ;[server, stranger] = await Promise.all([getIdentity('server', 'rsa'), getIdentity('stranger', 'rsa')])
  }, 60_000)

  describe.each([
    ['legacy', encryptTokenSecret, decryptTokenSecret, [0, 1, 63, 64]],
    ['RsaEncryptedSecret', encryptRsaSecret, decryptRsaSecret, [0, 1, 15, 16, 17, 64, 65, 5_000]],
  ] as const)('%s format', (format, encrypt, decrypt, lengths) => {
    it('returns the secret of any length', async () => {
      for (const length of lengths) {
        const expected = Uint8Array.from({ length }, (_, index) => (index * 7) % 256)
        const encrypted = await encrypt(policy, server.certificate, expected, serverNonce)
        expect(await decrypt(policy, server, encrypted, serverNonce)).toEqual(expected)
      }
    })

    it('rejects another nonce, certificate or content', async () => {
      const encrypted = await encrypt(policy, server.certificate, secret, serverNonce)

      await expectInvalid(decrypt(policy, server, encrypted, createSessionNonce()))
      await expectInvalid(decrypt(policy, stranger, encrypted, serverNonce))
      await expectInvalid(decrypt(policy, server, secret, serverNonce))
      await expectInvalid(decrypt(policy, server, new Uint8Array(0), serverNonce))
      await expectInvalid(decrypt(policy, server, encrypted.subarray(1), serverNonce))
      await expectInvalid(decrypt(policy, server, encrypted.subarray(0, -1), serverNonce))
    })

    it('rejects a secret that was changed anywhere', async () => {
      const encrypted = await encrypt(policy, server.certificate, secret, serverNonce)
      // The SigningTime is covered by the signature as well.
      for (let index = 0; index < encrypted.length; index += format === 'legacy' ? 37 : 5) {
        await expectInvalid(decrypt(policy, server, tamper(encrypted, index), serverNonce))
      }
    })
  })

  it('can be told apart by its format', async () => {
    const [legacy, encryptedSecret] = await Promise.all([
      encryptTokenSecret(policy, server.certificate, secret, serverNonce),
      encryptRsaSecret(policy, server.certificate, secret, serverNonce),
    ])
    expect(getEncryptedSecretTypeId(legacy)).toBeUndefined()
    expect(getEncryptedSecretTypeId(encryptedSecret)).toBe(RSA_ENCRYPTED_SECRET_TYPE_ID)
    expect(getEncryptedSecretTypeId(new Uint8Array(0))).toBeUndefined()
  })

  it('checks length, nonce and padding of the legacy format', async () => {
    const encode = (length: number, ...parts: (Uint8Array | number[])[]) => {
      const header = new Uint8Array(4)
      new DataView(header.buffer).setUint32(0, length, true)
      return policy.encrypt(server.certificate, new Uint8Array(Buffer.concat([header, ...parts.map((part) => Buffer.from(part))])))
    }
    const decrypt = async (encrypted: Promise<Uint8Array>) =>
      decryptTokenSecret(policy, server, await encrypted, serverNonce)
    const length = secret.length + serverNonce.length

    expect(await decrypt(encode(length, secret, serverNonce, [0, 0, 0]))).toEqual(secret)
    await expectInvalid(decrypt(encode(length, secret, serverNonce, [0, 1, 0])))
    await expectInvalid(decrypt(encode(length + 1, secret, serverNonce)))
    await expectInvalid(decrypt(encode(0xffffffff, secret, serverNonce)))
    await expectInvalid(decrypt(encode(serverNonce.length - 1, serverNonce)))
    await expectInvalid(decrypt(encode(0)))
    await expectInvalid(decrypt(policy.encrypt(server.certificate, Uint8Array.of(1, 2))))
  })

  it('accepts long passwords in the legacy format, but does not decrypt without limit', async () => {
    const encode = (size: number) => {
      const plainText = new Uint8Array(4 + size + serverNonce.length)
      new DataView(plainText.buffer).setUint32(0, plainText.length - 4, true)
      plainText.set(serverNonce, 4 + size)
      return policy.encrypt(server.certificate, plainText)
    }

    expect(await decryptTokenSecret(policy, server, await encode(300), serverNonce)).toHaveLength(300)
    await expectInvalid(decryptTokenSecret(policy, server, await encode(5_000), serverNonce))
  })
})

describe.each(byUri(SECURITY_POLICIES.filter((policy) => policy.enhancements)))('%s', (_name, policy) => {
  let client: ApplicationIdentity
  let stranger: ApplicationIdentity
  let receiver: EphemeralKeyPair

  beforeAll(async () => {
    const keyType = policy.certificateKeyType!
    ;[client, stranger] = await Promise.all([getIdentity('client', keyType), getIdentity('stranger', keyType)])
    receiver = await policy.enhancements!.keyExchange.generateKeyPair()
  }, 60_000)

  const decrypt = (encrypted: Uint8Array, nonce = serverNonce, sender = client, key = receiver) =>
    decryptEccSecret(policy, sender.certificate, key, encrypted, nonce)

  it('returns the secret of any length', async () => {
    for (const length of [0, 1, 6, 7, 16, 65, 5_000]) {
      const expected = Uint8Array.from({ length }, (_, index) => (index * 7) % 256)
      const encrypted = await encryptEccSecret(policy, client, receiver.publicKey, expected, serverNonce)
      expect(getEncryptedSecretTypeId(encrypted)).toBe(ECC_ENCRYPTED_SECRET_TYPE_ID)
      expect(await decrypt(encrypted)).toEqual(expected)
    }
  })

  it('accepts a sender that omits its certificate or adds the issuers (OPC 10000-4 Table 186)', async () => {
    const chain = new Uint8Array(Buffer.concat([client.certificate, stranger.certificate]))
    for (const certificateChain of [new Uint8Array(0), chain]) {
      const sender = { ...client, certificateChain }
      const encrypted = await encryptEccSecret(policy, sender, receiver.publicKey, secret, serverNonce)
      expect(await decrypt(encrypted)).toEqual(secret)
    }
  })

  it('rejects another nonce, sender or ephemeral key', async () => {
    const encrypted = await encryptEccSecret(policy, client, receiver.publicKey, secret, serverNonce)
    const otherKey = await policy.enhancements!.keyExchange.generateKeyPair()

    await expectInvalid(decrypt(encrypted, createSessionNonce()))
    await expectInvalid(decrypt(encrypted, serverNonce, stranger))
    await expectInvalid(decrypt(encrypted, serverNonce, client, otherKey))
    await expectInvalid(decrypt(secret))
    await expectInvalid(decrypt(new Uint8Array(0)))
    await expectInvalid(
      decrypt(await encryptEccSecret(policy, { ...stranger, certificateChain: client.certificate }, receiver.publicKey, secret, serverNonce)),
    )
  })

  it('rejects a secret that was changed anywhere', async () => {
    const encrypted = await encryptEccSecret(policy, client, receiver.publicKey, secret, serverNonce)
    for (let index = 0; index < encrypted.length; index += 29) {
      await expectInvalid(decrypt(tamper(encrypted, index)))
    }
    await expectInvalid(decrypt(tamper(encrypted, -1)))
    await expectInvalid(decrypt(encrypted.subarray(0, -1)))
  })
})

it('checks the padding of an EncryptedSecret (OPC 10000-4 Table 183)', () => {
  const payload = encodeSecretPayload(serverNonce, secret, 16)
  const paddingSize = payload[payload.length - 2]

  expect(paddingSize).toBeGreaterThan(1)
  expect(decodeSecretPayload(payload, serverNonce)).toEqual(secret)
  for (const index of [-1, -2, -3, -2 - paddingSize]) {
    expect(() => decodeSecretPayload(tamper(payload, index), serverNonce)).toThrow(SecurityChecksFailedError)
  }
})
