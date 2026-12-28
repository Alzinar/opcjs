/** Handling of OpenSecureChannel requests and rejected messages (OPC 10000-4 §5.6.2, 10000-6 §6.7). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  BinaryWriter,
  ChannelSecurity,
  createDefaultCertificateStore,
  createSessionNonce,
  findSecurityPolicy,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  MsgAsymmetric,
  MsgSequenceHeader,
  MsgTypeOpenFinal,
  OpenSecureChannelRequest,
  OpenSecureChannelResponse,
  ScMsgHeader,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
  SecureChannelChunkReader,
  SecureChannelChunkWriter,
  SecureChannelContext,
  SecureChannelFacade,
  SecureChannelMessageDecoder,
  SecureChannelMessageEncoder,
  SecureChannelTypeDecoder,
  SecureChannelTypeEncoder,
  SecurityTokenRequestTypeEnum,
  ServiceFault,
  StatusCode,
  TcpConnectionHandler,
  TcpMessageDecoupler,
  TcpMessageInjector,
} from 'opcjs-base'
import type { IOpcType, ScMsgBase } from 'opcjs-base'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import { SecureChannelServer } from '../src/secureChannel/secureChannelServer.js'

const { Issue, Renew } = SecurityTokenRequestTypeEnum
const { None, Sign, SignAndEncrypt } = MessageSecurityModeEnum
const policy = findSecurityPolicy(SECURITY_POLICY_BASIC256SHA256_URI)!

let pkiBaseDir: string
let secured: ChannelSecurity

beforeAll(async () => {
  pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-server-test-'))
  const store = await createDefaultCertificateStore({ pkiBaseDir })
  await store.generateOwn({ applicationUri: 'urn:test', commonName: 'test' })
  const local = (await loadApplicationIdentity(store))!
  secured = new ChannelSecurity(policy, SignAndEncrypt, {
    local,
    remoteCertificate: local.certificate,
  })
}, 60_000)

afterAll(async () => {
  await rm(pkiBaseDir, { recursive: true, force: true })
})

/** Runs a SecureChannelServer on decoded messages, without the layers below. */
function createChannel(security: ChannelSecurity) {
  const context = new SecureChannelContext('opc.wss://localhost', security, async () => security)
  const inbound = new TransformStream<ScMsgBase, ScMsgBase>()
  const outbound = new TransformStream<ScMsgBase, ScMsgBase>()
  new SecureChannelServer(
    context,
    inbound as unknown as SecureChannelTypeDecoder,
    outbound as unknown as SecureChannelTypeEncoder,
    vi.fn(),
  )
  const writer = inbound.writable.getWriter()
  writer.closed.catch(() => undefined)
  const reader = outbound.readable.getReader()

  const send = async (body: IOpcType): Promise<void> => {
    await writer.write(
      new MsgAsymmetric(
        new ScMsgHeader(MsgTypeOpenFinal, 0, context.channelId),
        await security.createSecurityHeader(),
        new MsgSequenceHeader(0, 1),
        body,
      ),
    )
  }
  /** Sends an OpenSecureChannel request and returns the status of the response. */
  const open = async (
    requestType: SecurityTokenRequestTypeEnum,
    securityMode: MessageSecurityModeEnum,
    clientNonce: Uint8Array | null = createSessionNonce(),
  ): Promise<StatusCode> => {
    const request = new OpenSecureChannelRequest()
    request.requestType = requestType
    request.securityMode = securityMode
    request.clientNonce = clientNonce
    request.requestedLifetime = 60_000
    void send(request)
    const response = (await reader.read()).value!.body as OpenSecureChannelResponse | ServiceFault
    const status = response.responseHeader.serviceResult
    expect(response).toBeInstanceOf(
      status === StatusCode.Good ? OpenSecureChannelResponse : ServiceFault,
    )
    return status
  }
  return { context, writer, send, open }
}

describe('OpenSecureChannel', () => {
  it('issues and renews tokens', async () => {
    const { context, open } = createChannel(secured)

    expect(await open(Issue, Sign)).toBe(StatusCode.Good)
    expect(context.security.mode).toBe(Sign)
    expect(await open(Renew, Sign)).toBe(StatusCode.Good)
  })

  it('rejects a renewal of a new channel and a second issue', async () => {
    const { open } = createChannel(secured)

    expect(await open(Renew, Sign)).toBe(StatusCode.BadRequestTypeInvalid)
    expect(await open(Issue, Sign)).toBe(StatusCode.Good)
    expect(await open(Issue, Sign)).toBe(StatusCode.BadRequestTypeInvalid)
  })

  it('rejects modes that do not fit the policy, and a changed mode', async () => {
    const channel = createChannel(secured)

    expect(await channel.open(Issue, None)).toBe(StatusCode.BadSecurityModeRejected)
    expect(await createChannel(ChannelSecurity.none).open(Issue, Sign, null)).toBe(
      StatusCode.BadSecurityModeRejected,
    )
    expect(await channel.open(Issue, SignAndEncrypt)).toBe(StatusCode.Good)
    expect(await channel.open(Renew, Sign)).toBe(StatusCode.BadSecurityModeRejected)
  })

  it('rejects missing, short and repeated nonces', async () => {
    const { open } = createChannel(secured)
    const nonce = createSessionNonce()

    expect(await open(Issue, Sign, null)).toBe(StatusCode.BadNonceInvalid)
    expect(await open(Issue, Sign, new Uint8Array(31))).toBe(StatusCode.BadNonceInvalid)
    expect(await open(Issue, Sign, nonce)).toBe(StatusCode.Good)
    expect(await open(Renew, Sign, nonce)).toBe(StatusCode.BadNonceInvalid)
  })

  it('rejects an ephemeral key that is not a valid public key', async () => {
    const ephemeral = new ChannelSecurity(
      findSecurityPolicy(SECURITY_POLICY_RSA_DH_AESGCM_URI)!,
      SignAndEncrypt,
      secured.certificates,
    )
    const { context, open } = createChannel(ephemeral)
    const { publicKey } = await ephemeral.policy.enhancements!.keyExchange.generateKeyPair()

    // Zero would lead to a shared secret that is known to everyone.
    expect(await open(Issue, Sign, new Uint8Array(384))).toBe(StatusCode.BadNonceInvalid)
    expect(await open(Issue, Sign, publicKey.slice(1))).toBe(StatusCode.BadNonceInvalid)
    expect(context.channelId).toBe(0)
    expect(await open(Issue, Sign, publicKey)).toBe(StatusCode.Good)
  })

  it('needs no nonce without security', async () => {
    expect(await createChannel(ChannelSecurity.none).open(Issue, None, null)).toBe(StatusCode.Good)
  })

  it('closes the connection when the message contains another request', async () => {
    const { context, writer, send } = createChannel(ChannelSecurity.none)
    context.onReceiveError = vi.fn()

    await send(new ServiceFault()).catch(() => undefined)

    await vi.waitFor(() => expect(context.onReceiveError).toHaveBeenCalledOnce())
    await expect(writer.closed).rejects.toThrow('Expected an OpenSecureChannelRequest')
  })
})

describe('rejected messages', () => {
  /** Encodes a message with the given type; the size is filled in. */
  function encode(type: string, writeBody: (writer: BinaryWriter) => void): Uint8Array {
    const writer = new BinaryWriter()
    for (const character of type) {
      writer.writeByte(character.charCodeAt(0))
    }
    writer.writeUInt32(0)
    writeBody(writer)
    writer.writeUInt32At(writer.getLength(), 4)
    return writer.getData()
  }

  it.each<[string, Uint8Array, StatusCode]>([
    [
      'an unsupported policy',
      encode('OPNF', (writer) => {
        writer.writeUInt32(0)
        writer.writeString('http://opcfoundation.org/UA/SecurityPolicy#Basic256')
        writer.writeInt32(-1) // SenderCertificate
        writer.writeInt32(-1) // ReceiverCertificateThumbprint
      }),
      StatusCode.BadSecurityPolicyRejected,
    ],
    [
      'an unknown channel',
      encode('MSGF', (writer) => {
        writer.writeUInt32(99)
        writer.writeUInt32(1)
      }),
      StatusCode.BadTcpSecureChannelUnknown,
    ],
  ])('with %s are answered with an Error message before closing', async (_name, message, status) => {
    const server = new OpcUaServer({ productName: 'TestServer', company: 'test', port: 0 })
    await server.start()
    try {
      const socket = new WebSocket(server.endpointUrl.replace(/^opc\.wss?:/, 'ws:'), 'opcua+uacp')
      const received: Buffer[] = []
      socket.on('message', (data: Buffer) => {
        received.push(data)
        if (data.toString('latin1', 0, 3) === 'ACK') socket.send(message)
      })
      socket.on('open', () => {
        socket.send(
          encode('HELF', (writer) => {
            for (const value of [0, 65536, 65536, 0, 0]) writer.writeUInt32(value)
            writer.writeString(server.endpointUrl)
          }),
        )
      })
      await new Promise((resolve) => socket.on('close', resolve))

      const error = received[received.length - 1]
      expect(error.toString('latin1', 0, 4)).toBe('ERRF')
      expect(error.readUInt32LE(8)).toBe(status)
      // No reason, as it might help an attacker (OPC 10000-6 §6.7.3).
      expect(error.readInt32LE(12)).toBe(-1)
    } finally {
      await server.stop()
    }
  }, 5000)
})

it('closes the connection after a CloseSecureChannel request, without a response (OPC 10000-6 §7.1.4)', async () => {
  const server = new OpcUaServer({ productName: 'TestServer', company: 'test', port: 0 })
  await server.start()
  const socket = new WebSocket(server.endpointUrl.replace(/^opc\.wss?:/, 'ws:'), 'opcua+uacp')
  try {
    const { encoder, decoder } = ConfigurationServer.getSimple('TestServer', 'test')
    const received: string[] = []
    const context = new SecureChannelContext(server.endpointUrl)
    const injector = new TcpMessageInjector()
    const handshake = new TcpConnectionHandler(injector, context)
    const decoupler = new TcpMessageDecoupler(handshake.onTcpMessage.bind(handshake))
    const inbound = decoupler.writable.getWriter()
    const typeDecoder = new SecureChannelTypeDecoder(decoder)
    const typeEncoder = new SecureChannelTypeEncoder(encoder)
    decoupler.readable
      .pipeThrough(new SecureChannelMessageDecoder(context))
      .pipeThrough(new SecureChannelChunkReader(context))
      .pipeTo(typeDecoder.writable)
      .catch(() => undefined)
    typeEncoder.readable
      .pipeThrough(new SecureChannelChunkWriter(context))
      .pipeThrough(new SecureChannelMessageEncoder(context))
      .pipeThrough(injector)
      // Leaves it to the server to close the socket.
      .pipeTo(new WritableStream({ write: (frame) => socket.send(frame) }))
      .catch(() => undefined)
    socket.on('message', (data: Buffer) => {
      received.push(data.toString('latin1', 0, 4))
      inbound.write(new Uint8Array(data)).catch(() => undefined)
    })
    const socketClosed = new Promise((resolve) => socket.on('close', resolve))
    await new Promise((resolve) => socket.on('open', resolve))
    await handshake.connect(server.endpointUrl)
    const channel = new SecureChannelFacade(context, typeDecoder, typeEncoder)
    await channel.openSecureChannel()

    channel.close()

    await socketClosed
    expect(received).toEqual(['ACKF', 'OPNF'])
  } finally {
    socket.terminate()
    await server.stop()
  }
}, 5000)
