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
  WebSocketReadableStream,
  WebSocketWritableStream,
} from 'opcjs-base'
import type { WebSocket as WsWebSocket } from 'ws'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { NodeWebSocketAdapter } from './nodeWebSocketAdapter.js'
import { TcpServerHandshakeTransform } from './tcpServerHandshakeTransform.js'
import { createSecurityNegotiator } from '../secureChannel/securityNegotiator.js'
import { SecureChannelServer, type ServerServiceHandler } from '../secureChannel/secureChannelServer.js'

/**
 * Manages one accepted WebSocket connection and its full OPC UA processing
 * pipeline.
 *
 * Inbound pipeline (decoding):
 *   WsWebSocket → NodeWebSocketAdapter → WebSocketReadableStream
 *     → TcpMessageDecoupler
 *     → TcpServerHandshakeTransform   (intercepts Hello, replies with Ack)
 *     → SecureChannelMessageDecoder → SecureChannelChunkReader
 *     → SecureChannelTypeDecoder
 *
 * Outbound pipeline (encoding):
 *   SecureChannelTypeEncoder → SecureChannelChunkWriter
 *     → SecureChannelMessageEncoder → TcpMessageInjector
 *     → NodeWebSocketAdapter → WsWebSocket
 *
 * The same {@link WebSocketReadableStream} and {@link WebSocketWritableStream}
 * from `opcjs-base` are used here as in the client — both now accept the
 * {@link WebSocketLike} interface, which {@link NodeWebSocketAdapter} implements.
 */
export class ConnectionHandler {
  private readonly logger = getLogger('transport.ConnectionHandler')

  constructor(
    ws: WsWebSocket,
    endpointUrl: string,
    configuration: ConfigurationServer,
    serviceHandler: ServerServiceHandler,
  ) {
    this.logger.info('New connection handler created')

    // ── WebSocket adapter (normalises ws EventEmitter → WebSocketLike) ─────
    const adapter = new NodeWebSocketAdapter(ws)

    // ── Streams reused from base package ───────────────────────────────────
    const readable = new WebSocketReadableStream(adapter, 1000)
    const writable = new WebSocketWritableStream(adapter)

    // ── Per-connection secure channel context ──────────────────────────────
    const scContext = new SecureChannelContext(
      endpointUrl,
      undefined,
      createSecurityNegotiator(configuration),
    )
    // The rejected message also errors the inbound pipeline, which closes the WebSocket.
    scContext.onReceiveError = (error) => adapter.send(encodeErrorMessage(error))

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
    tcpInjector.readable.pipeTo(writable).catch(onPipelineClosed)

    // ── Inbound pipeline ───────────────────────────────────────────────────
    const scMessageDecoder = new SecureChannelMessageDecoder(scContext)
    const scChunkReader = new SecureChannelChunkReader(scContext)
    const scTypeDecoder = new SecureChannelTypeDecoder(configuration.decoder)

    // TcpMessageDecoupler passes Hello bytes through; TcpServerHandshakeTransform
    // intercepts them, sends Ack via the injector, and does not forward them.
    readable
      .pipeThrough(new TcpMessageDecoupler(() => {}))
      .pipeThrough(new TcpServerHandshakeTransform(tcpInjector, scContext))
      .pipeTo(scMessageDecoder.writable)
      .catch(onPipelineClosed)
    scMessageDecoder.readable.pipeTo(scChunkReader.writable).catch(onPipelineClosed)
    scChunkReader.readable.pipeTo(scTypeDecoder.writable).catch(onPipelineClosed)

    // ── SecureChannelServer drives the request/response loop ───────────────
    new SecureChannelServer(scContext, scTypeDecoder, scTypeEncoder, serviceHandler)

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
