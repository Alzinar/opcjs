/**
 * SecurityPolicies with SecureChannelEnhancements: ECC_nistP256_AesGcm, ECC_nistP384_AesGcm,
 * ECC_curve25519_AesGcm and RSA_DH_AesGcm. What they send is checked with an independent
 * implementation of OPC 10000-6 §6.7.5, §6.8 and OPC 10000-4 §6.1.8 on top of node:crypto.
 */
import { createDecipheriv, createHash, hkdfSync, verify as nodeVerify, X509Certificate } from 'node:crypto'

import { beforeAll, describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
  getThumbprint,
} from '../../src/certificates/certificateCrypto'
import type { CertificateKeyType } from '../../src/certificates/certificateKeyType'
import type { EphemeralKeyPair } from '../../src/cryption/keyExchange'
import { InvalidPublicKeyError } from '../../src/cryption/keyExchange'
import { SecurityChecksFailedError } from '../../src/cryption/securityChecksFailedError'
import { MessageSecurityModeEnum } from '../../src/schema/enums'
import { AdditionalParametersType, EphemeralKeyType, SignatureData } from '../../src/schema/types'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { CertificatePolicyError } from '../../src/security/certificatePolicyError'
import { ChannelSecurity } from '../../src/security/channelSecurity'
import { encryptEccSecret } from '../../src/security/eccEncryptedSecret'
import { securityPolicyBasic256Sha256 } from '../../src/security/securityPolicyBasic256Sha256'
import {
  securityPolicyEccCurve25519AesGcm,
  securityPolicyEccNistP256AesGcm,
  securityPolicyEccNistP384AesGcm,
  securityPolicyRsaDhAesGcm,
} from '../../src/security/securityPoliciesAesGcm'
import { findSecurityPolicy } from '../../src/security/securityPolicies'
import {
  createEphemeralKeyError,
  createEphemeralKeyRequest,
  createEphemeralKeyResponse,
  getRequestedKeyPolicyUri,
  readEphemeralKey,
} from '../../src/security/sessionEphemeralKey'
import {
  createClientSignature,
  createServerSignature,
  createSessionNonce,
  verifyClientSignature,
  verifyServerSignature,
} from '../../src/security/sessionSignature'
import { ExtensionObject } from '../../src/types/extensionObject'
import { StatusCode } from '../../src/types/statusCode'

const { None, Sign, SignAndEncrypt } = MessageSecurityModeEnum
const HEADER_LENGTH = 16
const START = { tokenId: 0, lastSequenceNumber: 0 }

/** Parameters of the profiles 2324, 2285, 2287 and 2290, as node:crypto names them. */
const POLICIES = [
  {
    policy: securityPolicyEccNistP256AesGcm,
    name: 'ECC_nistP256_AesGcm',
    keyType: 'nistP256',
    otherKeyType: 'nistP384',
    nonceLength: 64,
    signatureHash: 'sha256',
    hash: 'sha256',
    keyLength: 16,
  },
  {
    policy: securityPolicyEccNistP384AesGcm,
    name: 'ECC_nistP384_AesGcm',
    keyType: 'nistP384',
    otherKeyType: 'nistP256',
    nonceLength: 96,
    signatureHash: 'sha384',
    hash: 'sha384',
    keyLength: 32,
  },
  {
    policy: securityPolicyEccCurve25519AesGcm,
    name: 'ECC_curve25519_AesGcm',
    keyType: 'curve25519',
    otherKeyType: 'nistP256',
    nonceLength: 32,
    signatureHash: null,
    hash: 'sha256',
    keyLength: 16,
  },
  {
    policy: securityPolicyRsaDhAesGcm,
    name: 'RSA_DH_AesGcm',
    keyType: 'rsa',
    otherKeyType: 'curve25519',
    nonceLength: 384,
    signatureHash: 'sha256',
    hash: 'sha256',
    keyLength: 16,
  },
] as const

function sequence(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index % 251)
}

function headers(): Uint8Array {
  return new Uint8Array(HEADER_LENGTH).fill(0x4d)
}

async function createIdentity(name: string, keyType: CertificateKeyType): Promise<ApplicationIdentity> {
  const { certificateDer, keyPair } = await generateSelfSignedCertificate(
    { applicationUri: `urn:test:${name}`, commonName: name },
    keyType,
  )
  return createApplicationIdentity(certificateDer, await exportPrivateKeyPkcs8(keyPair.privateKey))
}

function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts))
}

describe.each(POLICIES)('$name', (parameters) => {
  const { policy, keyLength, hash } = parameters
  let client: ApplicationIdentity
  let server: ApplicationIdentity

  beforeAll(async () => {
    client = await createIdentity('client', parameters.keyType)
    server = await createIdentity('server', parameters.keyType)
  }, 60_000)

  function verifySignature(certificate: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean {
    const key = new X509Certificate(certificate).publicKey
    return nodeVerify(parameters.signatureHash, data, { key, dsaEncoding: 'ieee-p1363' }, signature)
  }

  /** OPC 10000-6 §6.8.1, for a sender that is the client, the server, or that sends a secret. */
  function deriveKey(label: string, secret: Uint8Array, sender: Uint8Array, receiver: Uint8Array) {
    const salt = Buffer.concat([Buffer.of(keyLength + 12, 0), Buffer.from(label), sender, receiver])
    const keyData = Buffer.from(hkdfSync(hash, secret, salt, salt, keyLength + 12))
    return { key: keyData.subarray(0, keyLength), iv: keyData.subarray(keyLength) }
  }

  function decrypt(
    { key, iv }: { key: Buffer; iv: Buffer },
    additionalData: Uint8Array,
    sealed: Uint8Array,
    { tokenId, lastSequenceNumber } = START,
  ): Uint8Array {
    const maskedIv = Buffer.from(iv)
    maskedIv.writeUInt32LE((iv.readUInt32LE(0) ^ tokenId) >>> 0, 0)
    maskedIv.writeUInt32LE((iv.readUInt32LE(4) ^ lastSequenceNumber) >>> 0, 4)
    const decipher = createDecipheriv(keyLength === 16 ? 'aes-128-gcm' : 'aes-256-gcm', key, maskedIv)
    decipher.setAAD(additionalData)
    decipher.setAuthTag(sealed.subarray(sealed.length - 16))
    return concat(decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final())
  }

  /** Both ends of a channel after its first OpenSecureChannel exchange. */
  async function openChannel(mode = SignAndEncrypt) {
    const clientSide = new ChannelSecurity(policy, mode, { local: client, remoteCertificate: server.certificate })
    const serverSide = new ChannelSecurity(policy, mode, { local: server, remoteCertificate: client.certificate })
    const clientMessages = await clientSide.getAsymmetricSecurity()
    const serverMessages = await serverSide.getAsymmetricSecurity()
    // Every request is different, because of its nonce. Some signatures are deterministic.
    const body = crypto.getRandomValues(new Uint8Array(100))
    const request = await clientMessages.secure(headers(), body, START)
    await serverMessages.open(request, HEADER_LENGTH, START)
    const response = await serverMessages.secure(headers(), sequence(200), START)
    const opened = await clientMessages.open(response, HEADER_LENGTH, START)
    return { clientSide, serverSide, clientMessages, serverMessages, request, response, opened }
  }

  it('has the parameters of its profile', () => {
    expect(policy.uri).toBe(`http://opcfoundation.org/UA/SecurityPolicy#${parameters.name}`)
    expect(findSecurityPolicy(policy.uri)).toBe(policy)
    expect(policy.certificateKeyType).toBe(parameters.keyType)
    expect(policy.hasLegacySequenceNumbers).toBe(false)
    expect(policy.isNonceValid(new Uint8Array(parameters.nonceLength))).toBe(true)
    expect(policy.isNonceValid(new Uint8Array(parameters.nonceLength - 1))).toBe(false)
    expect(policy.isNonceValid(null)).toBe(false)
  })

  it('requires certificates with the key type of the profile', async () => {
    const other = await createIdentity('other', parameters.otherKeyType)

    expect(() => policy.checkCertificate(client.certificate)).not.toThrow()
    expect(() => policy.checkCertificate(other.certificate)).toThrow(CertificatePolicyError)
  }, 60_000)

  it('does not encrypt with certificates', async () => {
    expect(policy.asymmetricEncryptionUri).toBe('')
    await expect(policy.encrypt(server.certificate, sequence(10))).rejects.toThrow('does not encrypt')
  })

  describe('OpenSecureChannel messages', () => {
    it('are signed, and the first response is bound to the request', async () => {
      const { clientSide, serverSide, request, response, opened } = await openChannel()
      const signatureLength = policy.getSignatureLength(client)
      const requestSignature = request.slice(-signatureLength)
      const responseSignature = response.slice(-signatureLength)

      // OPC 10000-6 Figure 13: neither encrypted nor padded.
      expect(request).toHaveLength(HEADER_LENGTH + 100 + signatureLength)
      expect(new DataView(response.buffer).getUint32(4, true)).toBe(response.length)
      expect(opened).toEqual(sequence(200))
      expect(verifySignature(client.certificate, request.slice(0, -signatureLength), requestSignature)).toBe(true)
      // OPC 10000-6 §6.7.5, Figure 14.
      const responseData = concat(response.slice(0, -signatureLength), requestSignature)
      expect(verifySignature(server.certificate, responseData, responseSignature)).toBe(true)
      expect(await clientSide.getChannelThumbprint()).toEqual(responseSignature)
      expect(await serverSide.getChannelThumbprint()).toEqual(responseSignature)
    })

    it('are not bound when the token is renewed, and keep the ChannelThumbprint', async () => {
      const { clientSide, clientMessages, serverMessages } = await openChannel()
      const thumbprint = await clientSide.getChannelThumbprint()

      for (const [sender, receiver, certificate] of [
        [clientMessages, serverMessages, client.certificate],
        [serverMessages, clientMessages, server.certificate],
      ] as const) {
        const message = await sender.secure(headers(), sequence(100), START)
        expect(await receiver.open(message, HEADER_LENGTH, START)).toEqual(sequence(100))
        const signatureLength = policy.getSignatureLength(client)
        expect(verifySignature(certificate, message.slice(0, -signatureLength), message.slice(-signatureLength))).toBe(true)
      }
      expect(await clientSide.getChannelThumbprint()).toEqual(thumbprint)
    })

    it('are rejected if changed, truncated, or created for another request', async () => {
      const { response } = await openChannel()
      const { clientMessages, serverMessages, clientSide } = await openChannel()
      const message = await clientMessages.secure(headers(), sequence(100), START)
      message[HEADER_LENGTH] ^= 1

      await expect(serverMessages.open(message, HEADER_LENGTH, START)).rejects.toThrow(SecurityChecksFailedError)
      await expect(serverMessages.open(message.slice(0, 20), HEADER_LENGTH, START)).rejects.toThrow(SecurityChecksFailedError)

      const other = new ChannelSecurity(policy, SignAndEncrypt, clientSide.certificates)
      await expect(other.getChannelThumbprint()).rejects.toThrow('no ChannelThumbprint')
      const otherMessages = await other.getAsymmetricSecurity()
      await otherMessages.secure(headers(), sequence(101), START)
      await expect(otherMessages.open(response, HEADER_LENGTH, START)).rejects.toThrow(SecurityChecksFailedError)
    })

    it('leave room for the signature', async () => {
      const { clientMessages } = await openChannel()
      const length = clientMessages.getMaxPayloadLength(2048, HEADER_LENGTH)
      expect(await clientMessages.secure(headers(), sequence(length), START)).toHaveLength(2048)
    })
  })

  describe('messages', () => {
    const modes = [Sign, SignAndEncrypt]
    const position = { tokenId: 7, lastSequenceNumber: 0x80000003 }

    async function negotiate(mode: MessageSecurityModeEnum) {
      const clientAgreement = policy.createKeyAgreement('client')
      const serverAgreement = policy.createKeyAgreement('server')
      const next = async () => {
        const [clientExchange, serverExchange] = [
          await clientAgreement.startExchange(),
          await serverAgreement.startExchange(),
        ]
        return {
          clientNonce: clientExchange.nonce,
          serverNonce: serverExchange.nonce,
          clientSecurity: await clientExchange.deriveSecurity(mode, serverExchange.nonce),
          serverSecurity: await serverExchange.deriveSecurity(mode, clientExchange.nonce),
        }
      }
      return { next }
    }

    it.each(modes)('round-trip in mode %i, also after renewals', async (mode) => {
      const { next } = await negotiate(mode)
      const nonces = new Set<string>()
      let previous: Awaited<ReturnType<typeof next>> | undefined
      for (let token = 1; token <= 3; token++) {
        const current = await next()
        nonces.add(String(current.clientNonce)).add(String(current.serverNonce))
        for (const [sender, receiver] of [
          [current.clientSecurity, current.serverSecurity],
          [current.serverSecurity, current.clientSecurity],
        ] as const) {
          const chunk = await sender.secure(headers(), sequence(50), position)
          // OPC 10000-6 Figure 12: no padding, and the tag has 16 bytes.
          expect(chunk).toHaveLength(HEADER_LENGTH + 50 + 16)
          expect(new DataView(chunk.buffer).getUint32(4, true)).toBe(chunk.length)
          expect(await receiver.open(chunk, HEADER_LENGTH, position)).toEqual(sequence(50))
          // Keys differ by direction, and by token.
          await expect(sender.open(chunk, HEADER_LENGTH, position)).rejects.toThrow(SecurityChecksFailedError)
          if (previous) {
            await expect(previous.serverSecurity.open(chunk, HEADER_LENGTH, position)).rejects.toThrow(SecurityChecksFailedError)
          }
        }
        previous = current
      }
      expect(nonces.size).toBe(6)
    })

    it.each(modes)('are rejected in mode %i if anything was changed', async (mode) => {
      const { clientSecurity, serverSecurity } = await (await negotiate(mode)).next()
      const chunk = await clientSecurity.secure(headers(), sequence(20), position)
      for (let index = 0; index < chunk.length; index++) {
        const tampered = chunk.slice()
        tampered[index] ^= 1
        await expect(serverSecurity.open(tampered, HEADER_LENGTH, position)).rejects.toThrow(SecurityChecksFailedError)
      }
      for (const length of [HEADER_LENGTH, HEADER_LENGTH + 15, chunk.length - 1]) {
        await expect(serverSecurity.open(chunk.slice(0, length), HEADER_LENGTH, position)).rejects.toThrow(SecurityChecksFailedError)
      }
      await expect(
        serverSecurity.open(chunk, HEADER_LENGTH, { ...position, lastSequenceNumber: 4 }),
      ).rejects.toThrow(SecurityChecksFailedError)
    })

    it('are readable in mode Sign only', async () => {
      for (const [mode, isReadable] of [[Sign, true], [SignAndEncrypt, false]] as const) {
        const { clientSecurity } = await (await negotiate(mode)).next()
        const chunk = await clientSecurity.secure(headers(), sequence(20), position)
        expect(Buffer.from(chunk).includes(Buffer.from(sequence(20)))).toBe(isReadable)
        expect(clientSecurity.getMaxPayloadLength(8192, HEADER_LENGTH)).toBe(8192 - HEADER_LENGTH - 16)
      }
    })

    it('use the keys specified in OPC 10000-6 §6.8.1, chained when renewed', async () => {
      const agreement = policy.createKeyAgreement('client')
      let keyMaterial: Uint8Array | undefined
      for (let token = 1; token <= 3; token++) {
        const exchange = await agreement.startExchange()
        const serverKeys: EphemeralKeyPair = await policy.enhancements!.keyExchange.generateKeyPair()
        const security = await exchange.deriveSecurity(SignAndEncrypt, serverKeys.publicKey)
        const chunk = await security.secure(headers(), sequence(30), position)

        const secret = await serverKeys.deriveSharedSecret(exchange.nonce)
        const previous = keyMaterial
        keyMaterial = previous ? secret.map((byte, index) => byte ^ previous[index]) : secret
        const key = deriveKey('opcua-client', keyMaterial, exchange.nonce, serverKeys.publicKey)
        expect(decrypt(key, chunk.subarray(0, HEADER_LENGTH), chunk.subarray(HEADER_LENGTH), position)).toEqual(sequence(30))
      }
    })

    it('cannot be secured without SecurityMode or with an invalid nonce', async () => {
      const exchange = await policy.createKeyAgreement('server').startExchange()
      await expect(exchange.deriveSecurity(SignAndEncrypt, new Uint8Array(parameters.nonceLength))).rejects.toThrow(InvalidPublicKeyError)
      await expect(exchange.deriveSecurity(None, exchange.nonce)).rejects.toThrow(RangeError)
    })
  })

  describe('session signatures (OPC 10000-4 §6.1.8, Table 101)', () => {
    const thumbprint = (certificate: Uint8Array) => new Uint8Array(createHash(hash).update(certificate).digest())

    it('contain the values of the specification', async () => {
      const { clientSide, serverSide, response } = await openChannel()
      const nonces = { clientNonce: createSessionNonce(), serverNonce: createSessionNonce() }
      const channelThumbprint = response.slice(-policy.getSignatureLength(server))
      const [clientHash, serverHash] = [thumbprint(client.certificate), thumbprint(server.certificate)]

      const serverSignature = await createServerSignature(serverSide, nonces)
      const clientSignature = await createClientSignature(clientSide, nonces)

      expect([serverSignature.algorithm, clientSignature.algorithm]).toEqual([null, null])
      expect(
        verifySignature(
          server.certificate,
          concat(channelThumbprint, nonces.clientNonce, serverHash, clientHash, nonces.serverNonce),
          serverSignature.signature!,
        ),
      ).toBe(true)
      expect(
        verifySignature(
          client.certificate,
          concat(channelThumbprint, nonces.serverNonce, serverHash, serverHash, clientHash, nonces.clientNonce),
          clientSignature.signature!,
        ),
      ).toBe(true)
    })

    it('are only valid for the same channel and nonces, whatever the algorithm field says', async () => {
      const { clientSide, serverSide } = await openChannel()
      const other = await openChannel()
      const nonces = { clientNonce: createSessionNonce(), serverNonce: createSessionNonce() }
      const none = new Uint8Array(0)
      const serverSignature = await createServerSignature(serverSide, nonces)
      const clientSignature = await createClientSignature(clientSide, nonces)
      serverSignature.algorithm = clientSignature.algorithm = 'urn:ignored'

      expect(await verifyServerSignature(clientSide, serverSignature, none, nonces)).toBe(true)
      expect(await verifyClientSignature(serverSide, clientSignature, none, nonces)).toBe(true)

      expect(await verifyServerSignature(other.clientSide, serverSignature, none, nonces)).toBe(false)
      expect(await verifyClientSignature(other.serverSide, clientSignature, none, nonces)).toBe(false)
      for (const changed of ['clientNonce', 'serverNonce']) {
        const others = { ...nonces, [changed]: createSessionNonce() }
        expect(await verifyServerSignature(clientSide, serverSignature, none, others)).toBe(false)
        expect(await verifyClientSignature(serverSide, clientSignature, none, others)).toBe(false)
      }
      expect(await verifyClientSignature(serverSide, serverSignature, none, nonces)).toBe(false)
      expect(await verifyClientSignature(serverSide, new SignatureData(), none, nonces)).toBe(false)
      expect(await verifyClientSignature(serverSide, undefined, none, nonces)).toBe(false)
    })
  })

  describe('user token secrets', () => {
    it.each([0, 1, 8, 16, 100])('are encrypted as EccEncryptedSecret (%i bytes)', async (length) => {
      const receiver = await policy.enhancements!.keyExchange.generateKeyPair()
      const serverNonce = createSessionNonce()
      const before = Date.now()

      const encrypted = Buffer.from(
        await encryptEccSecret(policy, client, receiver.publicKey, sequence(length), serverNonce),
      )

      // OPC 10000-4 Tables 183 and 186.
      let offset = 0
      const read = (count: number) => encrypted.subarray(offset, (offset += count))
      const readBytes = () => read(read(4).readInt32LE())
      expect([...read(4)]).toEqual([1, 0, 0x8a, 0x44]) // i=17546
      expect(read(1)[0]).toBe(1)
      expect(read(4).readInt32LE()).toBe(encrypted.length - 9)
      expect(readBytes().toString()).toBe(policy.uri)
      expect(new Uint8Array(readBytes())).toEqual(client.certificate)
      const signingTime = Number(read(8).readBigInt64LE() / 10_000n) - 11_644_473_600_000
      expect(Math.abs(signingTime - before)).toBeLessThan(10_000)
      const keyDataLength = read(2).readUInt16LE()
      expect(keyDataLength).toBe(2 * (4 + parameters.nonceLength))
      const senderPublicKey = new Uint8Array(readBytes())
      expect(new Uint8Array(readBytes())).toEqual(receiver.publicKey)

      const signatureOffset = encrypted.length - policy.getSignatureLength(client)
      expect(verifySignature(client.certificate, encrypted.subarray(0, signatureOffset), encrypted.subarray(signatureOffset))).toBe(true)

      // OPC 10000-6 §6.8.3.
      const secret = await receiver.deriveSharedSecret(senderPublicKey)
      const key = deriveKey('opcua-secret', secret, senderPublicKey, receiver.publicKey)
      const payload = Buffer.from(decrypt(key, encrypted.subarray(0, offset), encrypted.subarray(offset, signatureOffset)))
      expect(payload.length % 16).toBe(0)
      expect(payload.readInt32LE(0)).toBe(32)
      expect(new Uint8Array(payload.subarray(4, 36))).toEqual(serverNonce)
      expect(payload.readInt32LE(36)).toBe(length)
      expect(new Uint8Array(payload.subarray(40, 40 + length))).toEqual(sequence(length))
      const paddingSize = payload.readUInt16LE(payload.length - 2)
      expect(paddingSize).toBe(payload.length - 42 - length)
      expect(paddingSize + length).toBeGreaterThanOrEqual(16)
      expect([...payload.subarray(40 + length, -2)]).toEqual(new Array(paddingSize).fill(paddingSize))
    })

    it('contain the entire certificate chain of the sender', async () => {
      const chain = concat(client.certificate, server.certificate)
      const receiver = await policy.enhancements!.keyExchange.generateKeyPair()
      const { certificateDer, keyPair } = await generateSelfSignedCertificate(
        { applicationUri: 'urn:test:chain', commonName: 'chain' },
        parameters.keyType,
      )
      const sender = await createApplicationIdentity(
        concat(certificateDer, chain),
        await exportPrivateKeyPkcs8(keyPair.privateKey),
      )

      const encrypted = Buffer.from(
        await encryptEccSecret(policy, sender, receiver.publicKey, sequence(8), createSessionNonce()),
      )

      const certificateOffset = 9 + 4 + policy.uri.length
      const length = encrypted.readInt32LE(certificateOffset)
      const certificates = encrypted.subarray(certificateOffset + 4, certificateOffset + 4 + length)
      expect(new Uint8Array(certificates)).toEqual(concat(certificateDer, chain))
      expect(sender.certificate).toEqual(certificateDer)
    })

    it('need the signed ephemeral key of the server', async () => {
      const { publicKey } = await policy.enhancements!.keyExchange.generateKeyPair()
      const request = createEphemeralKeyRequest(policy)
      expect(getRequestedKeyPolicyUri(request)).toBe(policy.uri)
      const response = await createEphemeralKeyResponse(policy, server, publicKey)

      expect(await readEphemeralKey(response, policy, server.certificate)).toEqual(publicKey)

      await expect(readEphemeralKey(response, policy, client.certificate)).rejects.toMatchObject({
        statusCode: StatusCode.BadSecurityChecksFailed,
      })
      const key = (response.data as AdditionalParametersType).parameters[0].value.value as ExtensionObject
      ;(key.data as EphemeralKeyType).publicKey = publicKey.slice(1)
      await expect(readEphemeralKey(response, policy, server.certificate)).rejects.toThrow('invalid')
      await expect(
        readEphemeralKey(createEphemeralKeyError(StatusCode.BadSecurityPolicyRejected), policy, server.certificate),
      ).rejects.toMatchObject({ statusCode: StatusCode.BadSecurityPolicyRejected })
      expect(await readEphemeralKey(ExtensionObject.newEmpty(), policy, server.certificate)).toBeUndefined()
      expect(getRequestedKeyPolicyUri(ExtensionObject.newEmpty())).toBeUndefined()
      expect(getRequestedKeyPolicyUri(undefined)).toBeUndefined()
    })
  })

  it('still identifies the receiver certificate by its SHA-1 thumbprint (OPC 10000-6 Table 58)', async () => {
    const { clientSide } = await openChannel()
    const header = await clientSide.createSecurityHeader()
    expect(header.receiverCertificateThumbprint).toEqual(await getThumbprint(server.certificate))
    expect(header.receiverCertificateThumbprint).toHaveLength(20)
  })
})

it('has no ephemeral keys and channel bound signatures with legacy policies', async () => {
  const identity = await createIdentity('client', 'rsa')
  await expect(
    encryptEccSecret(securityPolicyBasic256Sha256, identity, new Uint8Array(32), new Uint8Array(0), new Uint8Array(32)),
  ).rejects.toThrow('no ephemeral keys')
  const security = new ChannelSecurity(securityPolicyBasic256Sha256, Sign, {
    local: identity,
    remoteCertificate: identity.certificate,
  })
  await expect(security.getChannelThumbprint()).rejects.toThrow('no ChannelThumbprint')
}, 60_000)
