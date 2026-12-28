import {
  ChannelClosedError,
  type ChannelSecurity,
  createClientTransport,
  getLogger,
  MAX_TIMER_DELAY_MS,
  type MessageTransport,
  RequestTimeoutError,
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
} from 'opcjs-base'

import type { ConfigurationClient } from './configuration/configurationClient.js'
import type { ConnectionAttempts } from './connectionAttempts.js'
import { HelloRejectedError } from './helloRejectedError.js'

/** Connection to a server and the channel that uses it. Both have to be closed. */
export type TransportConnection = { transport: MessageTransport; sc: SecureChannelFacade }

/**
 * Closes both. After `attempts` were aborted, it drops the connection at once, without telling the
 * server or waiting for it to close its end.
 */
export function closeTransportConnection(
  { transport, sc }: TransportConnection,
  attempts: ConnectionAttempts,
): void {
  // Closing it here as well would discard the request that tells the server.
  const isClosedByChannel = sc.close({ notifyServer: !attempts.isAborted })
  if (attempts.isAborted) transport.terminate()
  else if (!isClosedByChannel) transport.close()
}

/**
 * Connects to the server once: opens the TCP connection or WebSocket, exchanges Hello and Acknowledge, and prepares
 * the SecureChannel, which the caller still has to open.
 *
 * @param attempts - Ends the attempt when they are stopped, even if the server does not answer.
 * @throws {HelloRejectedError} If the server answers with an Error message.
 * @throws {RequestTimeoutError} If the server does not answer in time.
 */
export async function openTransportConnection(
  endpointUrl: string,
  configuration: ConfigurationClient,
  security: ChannelSecurity,
  attempts: ConnectionAttempts,
): Promise<TransportConnection> {
  const logger = getLogger('TransportConnection')
  const { transport, connect } = createClientTransport(endpointUrl)
  const context = new SecureChannelContext(endpointUrl, security)

  const injector = new TcpMessageInjector()
  const handshake = new TcpConnectionHandler(injector, context)
  const decoupler = new TcpMessageDecoupler(handshake.onTcpMessage.bind(handshake), context)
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
  const connectionClosed = transport.readable.pipeTo(decoupler.writable).catch(onPipelineClosed)
  decoupler.readable.pipeTo(messageDecoder.writable).catch(onPipelineClosed)
  messageDecoder.readable.pipeTo(chunkReader.writable).catch(onPipelineClosed)
  chunkReader.readable.pipeTo(typeDecoder.writable).catch(onPipelineClosed)

  typeEncoder.readable.pipeTo(chunkWriter.writable).catch(onPipelineClosed)
  chunkWriter.readable.pipeTo(messageEncoder.writable).catch(onPipelineClosed)
  messageEncoder.readable.pipeTo(injector.writable).catch(onPipelineClosed)
  injector.readable.pipeTo(transport.writable).catch(onPipelineClosed)

  const sc = new SecureChannelFacade(
    context,
    typeDecoder,
    typeEncoder,
    configuration.requestTimeoutMs,
  )

  logger.debug(`Connecting to OPC UA server at ${endpointUrl}...`)
  try {
    await attempts.waitFor(connect())
    const accepted = Promise.race([
      // Sending the Hello message only fails if the connection is already closed.
      handshake.connect(endpointUrl).catch(() => false),
      connectionClosed.then(() => false),
    ])
    if (await limitTime(attempts.waitFor(accepted), configuration.requestTimeoutMs)) {
      logger.info('Connected to OPC UA server.')
      return { transport, sc }
    }
    const { remoteError } = context
    throw remoteError instanceof SecureChannelError
      ? new HelloRejectedError(remoteError.message, remoteError.statusCode)
      : new ChannelClosedError(
          'The server closed the connection without answering the Hello message',
        )
  } catch (error) {
    // The client closes the connection after an Error message (OPC 10000-6 §7.1.2.5).
    closeTransportConnection({ transport, sc }, attempts)
    throw error
  }
}

/** Limits the time the server may take to answer the Hello message. 0 means no limit. */
async function limitTime<T>(answer: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs === 0) return answer

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new RequestTimeoutError(`No answer to the Hello message within ${timeoutMs} ms`)),
      Math.min(timeoutMs, MAX_TIMER_DELAY_MS),
    )
  })
  try {
    return await Promise.race([answer, timeout])
  } finally {
    clearTimeout(timer)
  }
}
