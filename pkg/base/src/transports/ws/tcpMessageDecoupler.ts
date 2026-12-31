import { BinaryReader } from "../../codecs/binary/binaryReader";
import {
  MsgTypeAbort,
  MsgTypeChunk,
  MsgTypeCloseAbort,
  MsgTypeCloseChunk,
  MsgTypeCloseFinal,
  MsgTypeFinal,
  MsgTypeOpenAbort,
  MsgTypeOpenChunk,
  MsgTypeOpenFinal,
} from "../../secureChannel/messages/msgType";
import type { SecureChannelContext } from "../../secureChannel/secureChannelContext";
import { SecureChannelError } from "../../secureChannel/secureChannelError";
import { StatusCode } from "../../types/statusCode";
import { getLogger } from "../../utils/logger/loggerProvider";
import { MsgAck } from "../messages/msgAck";
import { MsgBase } from "../messages/msgBase";
import { MsgError } from "../messages/msgError";
import { MsgHeader } from "../messages/msgHeader";
import { MsgTypeAck, MsgTypeError, MsgTypeHello, MsgTypeReverseHello } from "../messages/msgTypes";

/** Size of the header that every message starts with (OPC 10000-6 §7.1.2.2). */
const HEADER_SIZE = 8;

const MESSAGE_TYPES = new Set<number>([
  MsgTypeHello,
  MsgTypeAck,
  MsgTypeError,
  MsgTypeReverseHello,
  MsgTypeOpenFinal,
  MsgTypeOpenChunk,
  MsgTypeOpenAbort,
  MsgTypeFinal,
  MsgTypeChunk,
  MsgTypeAbort,
  MsgTypeCloseFinal,
  MsgTypeCloseChunk,
  MsgTypeCloseAbort,
]);

/**
 * Splits the received bytes into messages. TCP does not preserve the boundaries between them, so a
 * chunk may contain several messages, or only a part of one.
 *
 * The messages of the handshake are handled outside of the pipeline, which only gets the others.
 */
export class TcpMessageDecoupler extends TransformStream<Uint8Array, Uint8Array> {
  private readonly logger = getLogger("transport.TcpMessageDecoupler");
  /** Beginning of a message that is not complete yet. */
  private parts: Uint8Array[] = [];
  private bufferedSize = 0;
  /** Number of bytes needed to continue: either a header, or the whole message. */
  private neededSize = HEADER_SIZE;

  private transform(chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>): void {
    this.parts.push(chunk);
    this.bufferedSize += chunk.length;
    // Only joins the parts once, as a large message may arrive in many of them.
    if (this.bufferedSize < this.neededSize) return;

    let data = joinParts(this.parts, this.bufferedSize);
    this.neededSize = HEADER_SIZE;
    while (data.length >= HEADER_SIZE) {
      const header = MsgHeader.decode(new BinaryReader(data));
      this.checkHeader(header);
      if (data.length < header.messageSize) {
        this.neededSize = header.messageSize;
        break;
      }
      this.handleMessage(header, data.subarray(0, header.messageSize), controller);
      data = data.subarray(header.messageSize);
    }
    this.parts = data.length > 0 ? [data] : [];
    this.bufferedSize = data.length;
  }

  /** @throws {SecureChannelError} If this is no message, or one that is larger than agreed. */
  private checkHeader({ messageType, messageSize }: MsgHeader): void {
    if (!MESSAGE_TYPES.has(messageType) || messageSize < HEADER_SIZE) {
      throw new SecureChannelError("Received data that is no message.", StatusCode.BadTcpMessageTypeInvalid);
    }
    if (messageSize > (this.context?.maxRecvBufferSize ?? Infinity)) {
      throw new SecureChannelError(
        `Received a message with ${messageSize} bytes, which is too large.`,
        StatusCode.BadTcpMessageTooLarge,
      );
    }
  }

  private handleMessage(
    header: MsgHeader,
    message: Uint8Array,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    const reader = new BinaryReader(message);
    MsgHeader.decode(reader);

    switch (header.messageType) {
      case MsgTypeAck:
        this.logger.debug("Received Acknowledge message from server.");
        this.onTcpMessage(MsgAck.decode(header, reader));
        break;

      case MsgTypeError:
        this.logger.debug("Received Error message from server.");
        this.onTcpMessage(MsgError.decode(header, reader));
        break;

      case MsgTypeReverseHello:
        this.logger.error("Unexpected ReverseHello message from server.");
        break;

      default:
        // Includes the Hello message, which the pipeline of a server handles.
        controller.enqueue(message);
        break;
    }
  }

  /**
   * @param onTcpMessage Callback for TCP-level Ack/Error messages from the remote.
   * @param context Limits the size of the messages, and is told about invalid ones.
   */
  constructor(
    private readonly onTcpMessage: (message: MsgBase) => void,
    private readonly context?: SecureChannelContext,
  ) {
    super({
      transform: (chunk, controller) => {
        try {
          this.transform(chunk, controller);
        } catch (error) {
          this.logger.error("Received message rejected:", error);
          this.context?.onReceiveError?.(error);
          // Errors the stream, which closes the connection.
          throw error;
        }
      },
    });
  }
}

function joinParts(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}
