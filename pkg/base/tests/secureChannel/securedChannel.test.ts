/** Checks applied to the messages of a secured channel (OPC 10000-6 §6.7.2, §6.7.4 and §6.7.7). */
import 'reflect-metadata'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
  getThumbprint,
} from '../../src/certificates/certificateCrypto'
import { MessageSecurityModeEnum } from '../../src/schema/enums'
import { SignatureData } from '../../src/schema/types'
import type { MsgBase } from '../../src/secureChannel/messages/msgBase'
import { MsgHeader } from '../../src/secureChannel/messages/msgHeader'
import { MsgSecurityHeaderAsymmetric } from '../../src/secureChannel/messages/msgSecurityHeaderAsymmetric'
import { MsgSecurityHeaderSymmetric } from '../../src/secureChannel/messages/msgSecurityHeaderSymmetric'
import { MsgSequenceHeader } from '../../src/secureChannel/messages/msgSequenceHeader'
import { MsgSymmetric } from '../../src/secureChannel/messages/msgSymmetric'
import { MsgTypeFinal } from '../../src/secureChannel/messages/msgType'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { SecureChannelMessageDecoder } from '../../src/secureChannel/secureChannelMessageDecoder'
import { SecureChannelMessageEncoder } from '../../src/secureChannel/secureChannelMessageEncoder'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { ChannelSecurity } from '../../src/security/channelSecurity'
import { securityPolicyBasic256Sha256 as policy } from '../../src/security/securityPolicyBasic256Sha256'
import {
  createSessionNonce,
  isSessionNonceValid,
  signSessionData,
  verifySessionSignature,
} from '../../src/security/sessionSignature'
import { encryptTokenSecret } from '../../src/security/tokenSecret'

const CHANNEL_ID = 7
const TOKEN_ID = 3

async function createIdentity(name: string): Promise<ApplicationIdentity> {
  const { certificateDer, keyPair } = await generateSelfSignedCertificate({
    applicationUri: `urn:test:${name}`,
    commonName: name,
  })
  return createApplicationIdentity(certificateDer, await exportPrivateKeyPkcs8(keyPair.privateKey))
}

let client: ApplicationIdentity
let server: ApplicationIdentity
let clientSide: ChannelSecurity
let serverSide: ChannelSecurity

beforeAll(async () => {
  client = await createIdentity('client')
  server = await createIdentity('server')
  const mode = MessageSecurityModeEnum.SignAndEncrypt
  clientSide = new ChannelSecurity(policy, mode, {
    local: client,
    remoteCertificate: server.certificate,
  })
  serverSide = new ChannelSecurity(policy, mode, {
    local: server,
    remoteCertificate: client.certificate,
  })
}, 60_000)

/** Secures `count` messages with one end of a channel and returns a decoder for the other end. */
async function createSecuredMessages(count: number) {
  const nonce = policy.createNonce()
  const security = await policy.createSymmetricSecurity(
    MessageSecurityModeEnum.SignAndEncrypt,
    nonce,
    nonce,
  )
  const createContext = (channelSecurity: ChannelSecurity): SecureChannelContext => {
    const context = new SecureChannelContext('opc.wss://localhost', channelSecurity)
    context.channelId = CHANNEL_ID
    context.tokens.add({ tokenId: TOKEN_ID, security, lifetimeMs: 60_000 })
    return context
  }

  const encoder = new SecureChannelMessageEncoder(createContext(clientSide))
  const encoderWriter = encoder.writable.getWriter()
  const encoderReader = encoder.readable.getReader()
  const frames: Uint8Array[] = []
  for (let index = 1; index <= count; index++) {
    const message = new MsgSymmetric(
      new MsgHeader(MsgTypeFinal, 0, CHANNEL_ID),
      new MsgSecurityHeaderSymmetric(0),
      new MsgSequenceHeader(0, index),
      Uint8Array.of(index),
    )
    void encoderWriter.write(message)
    frames.push((await encoderReader.read()).value!)
  }

  const decoder = new SecureChannelMessageDecoder(createContext(serverSide))
  const writer = decoder.writable.getWriter()
  writer.closed.catch(() => undefined)
  const reader = decoder.readable.getReader()
  const receive = async (frame: Uint8Array): Promise<MsgBase> => {
    writer.write(frame).catch(() => undefined)
    return (await reader.read()).value!
  }
  return { frames, receive }
}

describe('messages of a secured channel', () => {
  it('are accepted in the order in which they were sent', async () => {
    const { frames, receive } = await createSecuredMessages(2)

    expect((await receive(frames[0])).sequenceHeader.requestId).toBe(1)
    expect((await receive(frames[1])).sequenceHeader.requestId).toBe(2)
  })

  it('are rejected when replayed', async () => {
    const { frames, receive } = await createSecuredMessages(1)
    await receive(frames[0])

    await expect(receive(frames[0])).rejects.toThrow('Invalid sequence number')
  })

  it('are rejected when a message was suppressed', async () => {
    const { frames, receive } = await createSecuredMessages(3)
    await receive(frames[0])

    await expect(receive(frames[2])).rejects.toThrow('Invalid sequence number')
  })

  it.each([
    ['channel id', 8, 'another SecureChannel'],
    ['token id', 12, 'unknown or expired'],
    ['encrypted body', 20, /.*/],
  ])('are rejected when the %s was changed', async (_name, offset, message) => {
    const { frames, receive } = await createSecuredMessages(1)
    frames[0][offset] ^= 1

    await expect(receive(frames[0])).rejects.toThrow(message)
  })
})

describe('OpenSecureChannel security header', () => {
  it('is accepted by the peer it was created for', async () => {
    await expect(
      serverSide.verifySecurityHeader(await clientSide.createSecurityHeader()),
    ).resolves.toBeUndefined()
  })

  it('is rejected with another policy, sender or receiver', async () => {
    const serverThumbprint = await getThumbprint(server.certificate)
    const verify = (header: MsgSecurityHeaderAsymmetric): Promise<void> =>
      serverSide.verifySecurityHeader(header)

    await expect(verify(await ChannelSecurity.none.createSecurityHeader())).rejects.toThrow('SecurityPolicy')
    await expect(
      verify(new MsgSecurityHeaderAsymmetric(policy.uri, server.certificate, serverThumbprint)),
    ).rejects.toThrow('SenderCertificate differs')
    await expect(
      verify(new MsgSecurityHeaderAsymmetric(policy.uri, client.certificate, new Uint8Array(20))),
    ).rejects.toThrow('ReceiverCertificateThumbprint')
    await expect(
      verify(new MsgSecurityHeaderAsymmetric(policy.uri, Uint8Array.of(1, 2), serverThumbprint)),
    ).rejects.toThrow('missing or malformed')
  })
})

describe('session signatures (OPC 10000-4 §6.1.8)', () => {
  it('prove possession of the certificate for one nonce', async () => {
    const nonce = createSessionNonce()
    const signature = await signSessionData(clientSide, nonce)

    expect(signature.algorithm).toBe('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256')
    expect(await verifySessionSignature(serverSide, signature, server.certificate, nonce)).toBe(true)
    expect(
      await verifySessionSignature(serverSide, signature, server.certificate, createSessionNonce()),
    ).toBe(false)
    expect(await verifySessionSignature(serverSide, signature, client.certificate, nonce)).toBe(false)
  })

  it('must be present and use the algorithm of the policy', async () => {
    const nonce = createSessionNonce()
    const signature = await signSessionData(clientSide, nonce)
    signature.algorithm = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1'

    expect(await verifySessionSignature(serverSide, signature, server.certificate, nonce)).toBe(false)
    expect(await verifySessionSignature(serverSide, new SignatureData(), server.certificate, nonce)).toBe(false)
    expect(await verifySessionSignature(serverSide, undefined, server.certificate, nonce)).toBe(false)
  })

  it('are empty and not checked without security', async () => {
    const signature = await signSessionData(ChannelSecurity.none, new Uint8Array(0))

    expect(signature.signature).toBeNull()
    expect(
      await verifySessionSignature(ChannelSecurity.none, signature, new Uint8Array(0), new Uint8Array(0)),
    ).toBe(true)
  })

  it('need nonces of 32 to 128 bytes', () => {
    expect([31, 32, 128, 129].map((length) => isSessionNonceValid(new Uint8Array(length)))).toEqual([
      false, true, true, false,
    ])
    expect(isSessionNonceValid(null)).toBe(false)
  })
})

describe('legacy token secrets (OPC 10000-4 §7.40.2.2)', () => {
  it('contain length, secret and server nonce', async () => {
    const secret = new TextEncoder().encode('pässword')
    const nonce = createSessionNonce()

    const encrypted = await encryptTokenSecret(policy, server.certificate, secret, nonce)

    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, server.decryptionKey!, encrypted as BufferSource),
    )
    expect(new DataView(plain.buffer).getUint32(0, true)).toBe(secret.length + nonce.length)
    expect(plain.slice(4, 4 + secret.length)).toEqual(secret)
    expect(plain.slice(4 + secret.length)).toEqual(nonce)
  })

  it('are limited to 64 bytes', async () => {
    await expect(
      encryptTokenSecret(policy, server.certificate, new Uint8Array(65), createSessionNonce()),
    ).rejects.toThrow(RangeError)
  })
})
