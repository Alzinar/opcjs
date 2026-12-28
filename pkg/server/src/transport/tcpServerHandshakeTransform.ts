import {
  BinaryReader,
  BinaryWriter,
  MsgAck,
  MsgHello,
  SecureChannelError,
  StatusCode,
  TcpMsgHeader,
} from 'opcjs-base'
import type { SecureChannelContext, TcpMessageInjector } from 'opcjs-base'

/** Maximum buffer size the server will advertise and accept, in bytes. */
export const MAX_BUFFER_SIZE = 65_536

/** Smallest buffer that a client may have, which only suffices for ECC policies (OPC UA Part 6 §7.1.2.3). */
const MIN_BUFFER_SIZE = 1024

/** Longest `EndpointUrl` of a Hello message, in bytes (OPC UA Part 6 §7.1.2.3). */
const MAX_ENDPOINT_URL_LENGTH = 4096

/** Hex value of the Hello message type constant (HEL + 'F' isoframe indicator). */
const MSG_TYPE_HELLO = 'H'.charCodeAt(0) |
  ('E'.charCodeAt(0) << 8) |
  ('L'.charCodeAt(0) << 16) |
  ('F'.charCodeAt(0) << 24)

/**
 * Server-side TCP handshake as a `TransformStream`.
 *
 * Placed immediately after {@link TcpMessageDecoupler} in the server inbound
 * pipeline. The first message has to be a Hello message, and no other one may be. For it, the
 * transform:
 * 1. Negotiates buffer sizes per OPC UA Part 6 §7.1.2.
 * 2. Sends an Acknowledge message through the {@link TcpMessageInjector}.
 * 3. Does **not** forward the Hello frame downstream.
 *
 * All other frames are passed through unchanged so the rest of the pipeline
 * (SecureChannelMessageDecoder, etc.) processes them normally.
 */
export class TcpServerHandshakeTransform extends TransformStream<Uint8Array, Uint8Array> {
  /** @param onHello - Called when the Hello message was accepted */
  constructor(injector: TcpMessageInjector, context: SecureChannelContext, onHello?: () => void) {
    let isHelloExpected = true
    super({
      transform(chunk, controller) {
        try {
          const reader = new BinaryReader(chunk)
          const header = TcpMsgHeader.decode(reader)
          const isHello = header.messageType === MSG_TYPE_HELLO
          if (isHello !== isHelloExpected) {
            throw new SecureChannelError(
              isHello ? 'Received a second Hello message' : 'The first message is no Hello message',
              StatusCode.BadTcpMessageTypeInvalid,
            )
          }
          if (!isHello) {
            controller.enqueue(chunk)
            return
          }
          isHelloExpected = false
          const ack = acceptHello(MsgHello.decode(header, reader), context)
          const writer = new BinaryWriter()
          ack.encode(writer)
          injector.sendMessage(writer.getData())
          onHello?.()
        } catch (error) {
          context.onReceiveError?.(error)
          // Errors the stream, which closes the connection.
          throw error
        }
      },
    })
  }
}

/** Limits the buffer sizes of the connection to what both sides support, and answers the client. */
function acceptHello(hello: MsgHello, context: SecureChannelContext): MsgAck {
  if (new TextEncoder().encode(hello.EndpointUrl ?? '').length > MAX_ENDPOINT_URL_LENGTH) {
    throw new SecureChannelError('The endpoint URL is too long', StatusCode.BadTcpEndpointUrlInvalid)
  }
  if (Math.min(hello.ReceiveBufferSize, hello.SendBufferSize) < MIN_BUFFER_SIZE) {
    throw new SecureChannelError('The buffers of the client are too small', StatusCode.BadConnectionRejected)
  }
  // What one side sends is what the other one receives.
  context.maxRecvBufferSize = Math.min(hello.SendBufferSize, MAX_BUFFER_SIZE)
  context.maxSendBufferSize = Math.min(hello.ReceiveBufferSize, MAX_BUFFER_SIZE)
  return new MsgAck(0, context.maxRecvBufferSize, context.maxSendBufferSize, 0, 0)
}
