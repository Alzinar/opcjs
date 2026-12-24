/** Sequence numbers of messages (OPC 10000-6 §6.7.2.4 and §6.8.1, Table 69). */
import { beforeAll, describe, expect, it } from 'vitest'

import { exportPrivateKeyPkcs8, generateSelfSignedCertificate } from '../../src/certificates/certificateCrypto'
import { MessageSecurityModeEnum } from '../../src/schema/enums'
import type { MsgBase } from '../../src/secureChannel/messages/msgBase'
import { MsgAsymmetric } from '../../src/secureChannel/messages/msgAsymmetric'
import { MsgHeader } from '../../src/secureChannel/messages/msgHeader'
import { MsgSecurityHeaderSymmetric } from '../../src/secureChannel/messages/msgSecurityHeaderSymmetric'
import { MsgSequenceHeader } from '../../src/secureChannel/messages/msgSequenceHeader'
import { MsgSymmetric } from '../../src/secureChannel/messages/msgSymmetric'
import { MsgTypeFinal, MsgTypeOpenFinal } from '../../src/secureChannel/messages/msgType'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { SecureChannelMessageDecoder } from '../../src/secureChannel/secureChannelMessageDecoder'
import { SecureChannelMessageEncoder } from '../../src/secureChannel/secureChannelMessageEncoder'
import { legacySequenceNumbers, strictSequenceNumbers } from '../../src/secureChannel/sequenceNumbers'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { ChannelSecurity } from '../../src/security/channelSecurity'
import { securityPolicyEccNistP256AesGcm as policy } from '../../src/security/securityPoliciesAesGcm'

const MAX_UINT32 = 0xffffffff
const CHANNEL_ID = 5

describe('legacy sequence numbers', () => {
  const { first, getNext, isFirst, isSuccessor } = legacySequenceNumbers

  it('start with 1, but may start with any number', () => {
    expect(first).toBe(1)
    expect(isFirst(51)).toBe(true)
  })

  it('wrap after UInt32.MaxValue - 1024 to a number below 1024', () => {
    expect(getNext(MAX_UINT32 - 1024)).toBe(MAX_UINT32 - 1023)
    expect(getNext(MAX_UINT32 - 1023)).toBe(1)
    expect(isSuccessor(MAX_UINT32 - 1023, 1023)).toBe(true)
    expect(isSuccessor(MAX_UINT32 - 1023, 1024)).toBe(false)
    expect(isSuccessor(MAX_UINT32 - 1026, 1)).toBe(false)
  })
})

describe('strict sequence numbers', () => {
  const { first, getNext, isFirst, isSuccessor } = strictSequenceNumbers

  it('start with 0', () => {
    expect(first).toBe(0)
    expect(isFirst(0)).toBe(true)
    expect(isFirst(1)).toBe(false)
  })

  it('wrap from UInt32.MaxValue to 0', () => {
    expect(getNext(MAX_UINT32 - 1)).toBe(MAX_UINT32)
    expect(getNext(MAX_UINT32)).toBe(0)
    expect(isSuccessor(MAX_UINT32, 0)).toBe(true)
    expect(isSuccessor(MAX_UINT32, 1)).toBe(false)
    expect(isSuccessor(MAX_UINT32 - 1, 0)).toBe(false)
    expect(isSuccessor(7, 9)).toBe(false)
    expect(isSuccessor(7, 7)).toBe(false)
  })
})

describe('channel with SecureChannelEnhancements', () => {
  let client: ApplicationIdentity
  let server: ApplicationIdentity

  async function createIdentity(name: string): Promise<ApplicationIdentity> {
    const { certificateDer, keyPair } = await generateSelfSignedCertificate(
      { applicationUri: `urn:test:${name}`, commonName: name },
      'nistP256',
    )
    return createApplicationIdentity(certificateDer, await exportPrivateKeyPkcs8(keyPair.privateKey))
  }

  beforeAll(async () => {
    client = await createIdentity('client')
    server = await createIdentity('server')
  })

  /** Connects the message pipeline of a client with the one of a server, which is negotiated. */
  async function connect() {
    const mode = MessageSecurityModeEnum.SignAndEncrypt
    const clientContext = new SecureChannelContext(
      'opc.wss://localhost',
      new ChannelSecurity(policy, mode, { local: client, remoteCertificate: server.certificate }),
    )
    const serverContext = new SecureChannelContext('opc.wss://localhost', undefined, async () =>
      new ChannelSecurity(policy, mode, { local: server, remoteCertificate: client.certificate }),
    )
    const clientExchange = await policy.createKeyAgreement('client').startExchange()
    const serverExchange = await policy.createKeyAgreement('server').startExchange()
    const token = { tokenId: 3, lifetimeMs: 60_000 }
    clientContext.tokens.add({ ...token, security: await clientExchange.deriveSecurity(mode, serverExchange.nonce) })
    serverContext.tokens.add({ ...token, security: await serverExchange.deriveSecurity(mode, clientExchange.nonce) })
    clientContext.channelId = serverContext.channelId = CHANNEL_ID
    return { clientContext, serverContext }
  }

  function createTransfer(sender: SecureChannelContext, receiver: SecureChannelContext) {
    const encoder = new SecureChannelMessageEncoder(sender)
    const decoder = new SecureChannelMessageDecoder(receiver)
    const [encoderWriter, encoderReader] = [encoder.writable.getWriter(), encoder.readable.getReader()]
    const [decoderWriter, decoderReader] = [decoder.writable.getWriter(), decoder.readable.getReader()]
    decoderWriter.closed.catch(() => undefined)
    return async (message: MsgBase): Promise<MsgBase> => {
      void encoderWriter.write(message)
      const { value: frame } = await encoderReader.read()
      decoderWriter.write(frame!).catch(() => undefined)
      return (await decoderReader.read()).value!
    }
  }

  async function createOpenMessage(context: SecureChannelContext): Promise<MsgBase> {
    return new MsgAsymmetric(
      new MsgHeader(MsgTypeOpenFinal, 0, 0),
      await context.security.createSecurityHeader(),
      new MsgSequenceHeader(0, 1),
      new Uint8Array(10),
    )
  }

  function createMessage(): MsgBase {
    return new MsgSymmetric(
      new MsgHeader(MsgTypeFinal, 0, CHANNEL_ID),
      new MsgSecurityHeaderSymmetric(0),
      new MsgSequenceHeader(0, 2),
      Uint8Array.of(1, 2, 3),
    )
  }

  it('counts from 0 in both directions, across all kinds of messages', async () => {
    const { clientContext, serverContext } = await connect()
    const [toServer, toClient] = [
      createTransfer(clientContext, serverContext),
      createTransfer(serverContext, clientContext),
    ]
    const received: number[][] = [[], []]
    const exchange = async (create: (context: SecureChannelContext) => MsgBase | Promise<MsgBase>) => {
      received[0].push((await toServer(await create(clientContext))).sequenceHeader.sequenceNumber)
      received[1].push((await toClient(await create(serverContext))).sequenceHeader.sequenceNumber)
    }

    await exchange(createOpenMessage)
    await exchange(createMessage)
    await exchange(createMessage)
    await exchange(createOpenMessage)
    await exchange(createMessage)

    expect(received).toEqual([[0, 1, 2, 3, 4], [0, 1, 2, 3, 4]])
  })

  it('wraps to 0, and still decrypts', async () => {
    const { clientContext, serverContext } = await connect()
    const toServer = createTransfer(clientContext, serverContext)
    await toServer(await createOpenMessage(clientContext))
    clientContext.sequenceNumber = MAX_UINT32
    serverContext.lastRemoteSequenceNumber = MAX_UINT32 - 1

    expect((await toServer(createMessage())).sequenceHeader.sequenceNumber).toBe(MAX_UINT32)
    expect((await toServer(createMessage())).sequenceHeader.sequenceNumber).toBe(0)
    expect((await toServer(createMessage())).sequenceHeader.sequenceNumber).toBe(1)
  })

  it('must start with 0', async () => {
    const { clientContext, serverContext } = await connect()
    clientContext.sequenceNumber = 1
    const toServer = createTransfer(clientContext, serverContext)

    await expect(toServer(await createOpenMessage(clientContext))).rejects.toThrow('Invalid sequence number')
  })
})
