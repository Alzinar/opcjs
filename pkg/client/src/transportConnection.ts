import {
  ChannelClosedError,
  type ChannelSecurity,
  type Configuration,
  getLogger,
  SecureChannelChunkReader,
  SecureChannelChunkWriter,
  SecureChannelContext,
  SecureChannelError,
  SecureChannelFacade,
  SecureChannelMessageDecoder,
  SecureChannelMessageEncoder,
  SecureChannelTypeDecoder,
  SecureChannelTypeEncoder,
  TcpConnectionHandler,
  TcpMessageDecoupler,
  TcpMessageInjector,
  WebSocketFascade,
  WebSocketReadableStream,
  WebSocketWritableStream,
} from 'opcjs-base'

import type { ConnectionAttempts } from './connectionAttempts.js'
import { HelloRejectedError } from './helloRejectedError.js'

/** Connection to a server and the channel that uses it. Both have to be closed. */
export type TransportConnection = { ws: WebSocketFascade; sc: SecureChannelFacade }

/**
 * Connects to the server once: opens the WebSocket, exchanges Hello and Acknowledge, and prepares
 * the SecureChannel, which the caller still has to open.
 *
 * @param attempts - Ends the attempt when they are stopped, even if the server does not answer.
 * @throws {HelloRejectedError} If the server answers with an Error message.
 */
export async function openTransportConnection(
  endpointUrl: string,
  configuration: Configuration,
  security: ChannelSecurity,
  attempts: ConnectionAttempts,
): Promise<TransportConnection> {
  const logger = getLogger('TransportConnection')
  const ws = new WebSocketFascade({ endpoint: endpointUrl })
  const context = new SecureChannelContext(endpointUrl, security)

  const webSocketReadable = new WebSocketReadableStream(ws, 1000)
  const injector = new TcpMessageInjector()
  const handshake = new TcpConnectionHandler(injector, context)
  const decoupler = new TcpMessageDecoupler(handshake.onTcpMessage.bind(handshake))
  const messageDecoder = new SecureChannelMessageDecoder(context)
  const chunkReader = new SecureChannelChunkReader(context)
  const typeDecoder = new SecureChannelTypeDecoder(configuration.decoder)

  const typeEncoder = new SecureChannelTypeEncoder(configuration.encoder)
  const chunkWriter = new SecureChannelChunkWriter(context)
  const messageEncoder = new SecureChannelMessageEncoder(context)

  // An error in one stage, e.g. a message that fails the security checks, closes the connection
  // by propagating to the others. The facade reports it to the callers of pending requests, so
  // it must not surface as an unhandled rejection as well.
  const onPipelineClosed = (error: unknown): void => {
    logger.debug('Connection pipeline closed:', error)
  }
  const socketClosed = webSocketReadable.pipeTo(decoupler.writable).catch(onPipelineClosed)
  decoupler.readable.pipeTo(messageDecoder.writable).catch(onPipelineClosed)
  messageDecoder.readable.pipeTo(chunkReader.writable).catch(onPipelineClosed)
  chunkReader.readable.pipeTo(typeDecoder.writable).catch(onPipelineClosed)

  typeEncoder.readable.pipeTo(chunkWriter.writable).catch(onPipelineClosed)
  chunkWriter.readable.pipeTo(messageEncoder.writable).catch(onPipelineClosed)
  messageEncoder.readable.pipeTo(injector.writable).catch(onPipelineClosed)
  injector.readable.pipeTo(new WebSocketWritableStream(ws)).catch(onPipelineClosed)

  const sc = new SecureChannelFacade(context, typeDecoder, typeEncoder)

  logger.debug(`Connecting to OPC UA server at ${endpointUrl}...`)
  await ws.connect()
  const accepted = Promise.race([
    // Sending the Hello message only fails if the connection is already closed.
    handshake.connect(endpointUrl).catch(() => false),
    socketClosed.then(() => false),
  ])
  const isAccepted = await attempts.waitFor(accepted).catch(() => false)
  if (isAccepted) {
    logger.info('Connected to OPC UA server.')
    return { ws, sc }
  }

  // The client closes the connection after an Error message (OPC 10000-6 §7.1.2.5).
  sc.close()
  ws.close()
  attempts.throwIfStopped()
  const { remoteError } = context
  throw remoteError instanceof SecureChannelError
    ? new HelloRejectedError(remoteError.message, remoteError.statusCode)
    : new ChannelClosedError('The server closed the connection without answering the Hello message')
}
