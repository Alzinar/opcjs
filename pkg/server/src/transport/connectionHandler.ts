import {
  BinaryWriter,
  getLogger,
  MsgError,
  SecureChannelChunkReader,
  SecureChannelChunkWriter,
  SecureChannelContext,
  SecureChannelMessageDecoder,
  SecureChannelMessageEncoder,
  SecureChannelTypeDecoder,
  SecureChannelTypeEncoder,
  StatusCode,
  TcpMessageDecoupler,
  TcpMessageInjector,
} from 'opcjs-base'
import type { MessageTransport } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { MAX_BUFFER_SIZE, TcpServerHandshakeTransform } from './tcpServerHandshakeTransform.js'
import { createSecurityNegotiator } from '../secureChannel/securityNegotiator.js'
import { SecureChannelServer, type ServerServiceHandler } from '../secureChannel/secureChannelServer.js'

/**
 * Manages one accepted connection and its full OPC UA processing
 * pipeline.
 *
 * Inbound pipeline (decoding):
 *   MessageTransport (TCP or WebSocket)
 *     → TcpMessageDecoupler           (splits the received bytes into messages)
 *     → TcpServerHandshakeTransform   (intercepts Hello, replies with Ack)
 *     → SecureChannelMessageDecoder → SecureChannelChunkReader
 *     → SecureChannelTypeDecoder
 *
 * Outbound pipeline (encoding):
 *   SecureChannelTypeEncoder → SecureChannelChunkWriter
 *     → SecureChannelMessageEncoder → TcpMessageInjector
 *     → MessageTransport
 */
export class ConnectionHandler {
  private readonly logger = getLogger('transport.ConnectionHandler')

  constructor(
    transport: MessageTransport,
    endpointUrl: string,
    configuration: ConfigurationServer,
    serviceHandler: ServerServiceHandler,
    /** Called when the secure channel has ended, if there was one. */
    onChannelClosed?: (channelId: number) => void,
  ) {
    this.logger.info('New connection handler created')

    // ── Per-connection secure channel context ──────────────────────────────
    const scContext = new SecureChannelContext(
      endpointUrl,
      undefined,
      createSecurityNegotiator(configuration),
    )
    // Applies until the handshake, so that nobody can make the server wait for a huge message.
    scContext.maxRecvBufferSize = MAX_BUFFER_SIZE
    // The rejected message also errors the inbound pipeline, which closes the connection.
    scContext.onReceiveError = (error) => {
      try {
        transport.send(encodeErrorMessage(error))
      } catch (sendError) {
        this.logger.debug('Error message not sent:', sendError)
      }
    }
    // Clients that never say Hello must not occupy a connection (OPC UA Part 6 §7.1.3).
    const helloTimer = setTimeout(() => {
      this.logger.warn(`No Hello message within ${configuration.helloTimeoutMs} ms`)
      scContext.onReceiveError?.({ statusCode: StatusCode.BadTimeout })
      transport.close()
    }, configuration.helloTimeoutMs)
    const stopHelloTimer = (): void => clearTimeout(helloTimer)

    // An error in one stage closes the connection by propagating to the other stages. It is
    // logged where it occurs, and must not surface as an unhandled rejection that would end
    // the server process.
    const onPipelineClosed = (error: unknown): void => {
      this.logger.debug('Connection pipeline closed:', error)
    }

    // ── Outbound pipeline ──────────────────────────────────────────────────
    const tcpInjector = new TcpMessageInjector()
    const scTypeEncoder = new SecureChannelTypeEncoder(configuration.encoder)
    const scChunkWriter = new SecureChannelChunkWriter(scContext)
    const scMessageEncoder = new SecureChannelMessageEncoder(scContext)

    scTypeEncoder.readable.pipeTo(scChunkWriter.writable).catch(onPipelineClosed)
    scChunkWriter.readable.pipeTo(scMessageEncoder.writable).catch(onPipelineClosed)
    scMessageEncoder.readable.pipeTo(tcpInjector.writable).catch(onPipelineClosed)
    tcpInjector.readable.pipeTo(transport.writable).catch(onPipelineClosed)

    // ── Inbound pipeline ───────────────────────────────────────────────────
    const scMessageDecoder = new SecureChannelMessageDecoder(scContext)
    const scChunkReader = new SecureChannelChunkReader(scContext)
    const scTypeDecoder = new SecureChannelTypeDecoder(configuration.decoder)

    // TcpMessageDecoupler passes Hello bytes through; TcpServerHandshakeTransform
    // intercepts them, sends Ack via the injector, and does not forward them.
    transport.readable
      .pipeThrough(new TcpMessageDecoupler(() => {}, scContext))
      .pipeThrough(new TcpServerHandshakeTransform(tcpInjector, scContext, stopHelloTimer))
      .pipeTo(scMessageDecoder.writable)
      .catch(onPipelineClosed)
      .finally(stopHelloTimer)
    scMessageDecoder.readable.pipeTo(scChunkReader.writable).catch(onPipelineClosed)
    scChunkReader.readable.pipeTo(scTypeDecoder.writable).catch(onPipelineClosed)

    // ── SecureChannelServer drives the request/response loop ───────────────
    new SecureChannelServer(scContext, scTypeDecoder, scTypeEncoder, serviceHandler, onChannelClosed)

    this.logger.debug('Connection pipeline established')
  }
}

/**
 * Encodes the Error message that announces the end of the connection (OPC UA Part 6 §7.1.2.5).
 * It only contains the status code, as the reason of security failures must not be disclosed
 * (OPC UA Part 6 §6.7.3).
 */
function encodeErrorMessage(error: unknown): Uint8Array {
  const { statusCode } = (error ?? {}) as { statusCode?: unknown }
  const message = new MsgError(
    typeof statusCode === 'number' ? statusCode : StatusCode.BadTcpInternalError,
    null,
  )
  const writer = new BinaryWriter()
  message.encode(writer)
  writer.writeUInt32At(writer.getLength(), 4)
  return writer.getData()
}
