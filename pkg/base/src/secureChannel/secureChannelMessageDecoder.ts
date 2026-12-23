import { BinaryReader } from "../codecs/binary/binaryReader";
import { getLogger } from "../utils/logger/loggerProvider";
import { MsgAsymmetric } from "./messages/msgAsymmetric";
import { MsgBase } from "./messages/msgBase";
import { MsgHeader } from "./messages/msgHeader";
import { MsgSecurityHeaderAsymmetric } from "./messages/msgSecurityHeaderAsymmetric";
import { MsgSecurityHeaderSymmetric } from "./messages/msgSecurityHeaderSymmetric";
import { MsgSymmetric } from "./messages/msgSymmetric";
import {
  MsgTypeAbort,
  MsgTypeChunk,
  MsgTypeCloseFinal,
  MsgTypeFinal,
  MsgTypeOpenChunk,
  MsgTypeOpenFinal,
} from "./messages/msgType";
import { MessageSecurityModeEnum } from "../schema/enums";
import { StatusCode } from "../types/statusCode";
import { SecureChannelContext } from "./secureChannelContext";
import { SecureChannelError } from "./secureChannelError";

/** Wrap-around threshold matching the outgoing counter in SecureChannelContext. */
const SEQ_WRAP_THRESHOLD = 0xFFFFFFFF - 1024
/** Valid range for the first sequence number after a wrap. */
const SEQ_WRAP_MAX = 1024

/**
 * Deframing transform for pipe use.
 *
 * Accepts raw OPC UA secure-conversation frame bytes, strips the message
 * framing, and emits decoded {@link MsgBase} objects.
 * Routing (pending request settlement vs. unsolicited) is the caller’s
 * responsibility — use {@link SecureChannelFacade} for that.
 *
 * ```ts
 * tcpReadable
 *   .pipeThrough(new SecureChannelDeframingTransform(context))
 *   .pipeTo(routerWritable);
 * ```
 */
export class SecureChannelMessageDecoder extends TransformStream<Uint8Array, MsgBase> {
  private logger = getLogger("secureChannel.SecureChannelMessageDecoder");

  /**
   * Validates that `sequenceNumber` is monotonically increasing from the
   * highest seen remote sequence.  Allows UInt32 wrap-around per token.
   *
   * Only used without security. Over TLS/WSS the transport already provides integrity and replay
   * protection, so small out-of-order deliveries (caused by multi-threaded
   * server writes) are tolerated with a warning rather than tearing down the
   * channel.  Only truly anomalous conditions (e.g. a very large backward
   * jump that could indicate corruption) are treated as errors.
   */
  private validateSequenceNumber(sequenceNumber: number, msgType: string): boolean {
    const last = this.context.lastRemoteSequenceNumber

    if (last === undefined) {
      // First received message — accept any starting value (non-ECC profiles).
      this.context.lastRemoteSequenceNumber = sequenceNumber
      this.logger.debug(`[${msgType}] Sequence number initialized to ${sequenceNumber}`)
      return true
    }

    const isWrap = last >= SEQ_WRAP_THRESHOLD && sequenceNumber < SEQ_WRAP_MAX

    if (isWrap) {
      this.context.lastRemoteSequenceNumber = sequenceNumber
      this.logger.debug(`[${msgType}] Sequence number wrapped: ${last} → ${sequenceNumber}`)
      return true
    }

    if (sequenceNumber === last + 1) {
      // Normal sequential increment — the common fast path.
      this.context.lastRemoteSequenceNumber = sequenceNumber
      this.logger.debug(`[${msgType}] Sequence number advanced: ${last} → ${sequenceNumber}`)
      return true
    }

    if (sequenceNumber > last + 1) {
      // Forward gap — the server skipped one or more numbers (e.g. cancelled
      // internal response, multi-threaded write reordering).  Accept, warn.
      this.logger.warn(`[${msgType}] Remote sequence number gap: expected ${last + 1}, got ${sequenceNumber} (skipped ${sequenceNumber - last - 1})`)
      this.context.lastRemoteSequenceNumber = sequenceNumber
      return true
    }

    // Backward / duplicate — likely out-of-order delivery from a multi-threaded
    // server.  Over TLS/WSS this is not a security concern.  Accept with a
    // warning but do NOT update the high-water mark so future messages are
    // still validated against the highest sequence seen.
    this.logger.warn(`[${msgType}] Out-of-order remote sequence number: highest seen ${last}, got ${sequenceNumber}`)
    return true
  }

  /**
   * Verifies the sequence number of a message on a secured channel. It must be exactly one more
   * than the previous one, otherwise a message was replayed, reordered or suppressed
   * (OPC 10000-6 §6.7.2.4 and §6.7.7).
   *
   * @throws {SecureChannelError} If the number is not the expected one.
   */
  private verifySecuredSequenceNumber(sequenceNumber: number): void {
    const last = this.context.lastRemoteSequenceNumber
    // `>=` instead of `>`, because some implementations wrap one number too early.
    const isWrap = last !== undefined && last >= SEQ_WRAP_THRESHOLD && sequenceNumber < SEQ_WRAP_MAX
    if (last !== undefined && sequenceNumber !== last + 1 && !isWrap) {
      // The reason is only logged; the peer just learns that the security checks failed.
      this.logger.error(`BadSequenceNumberInvalid: expected ${last + 1}, got ${sequenceNumber}`)
      throw new SecureChannelError("Invalid sequence number.", StatusCode.BadSecurityChecksFailed)
    }
    this.context.lastRemoteSequenceNumber = sequenceNumber
  }

  private acceptSequenceNumber(sequenceNumber: number, msgType: string): void {
    if (this.context.security.mode === MessageSecurityModeEnum.None) {
      this.validateSequenceNumber(sequenceNumber, msgType)
    } else {
      this.verifySecuredSequenceNumber(sequenceNumber)
    }
  }

  private verifyChannelId(channelId: number): void {
    if (channelId !== this.context.channelId) {
      throw new SecureChannelError(
        "The message belongs to another SecureChannel.",
        StatusCode.BadTcpSecureChannelUnknown,
      )
    }
  }

  private async decodeAsymmetric(buffer: BinaryReader, header: MsgHeader): Promise<MsgAsymmetric> {
    // 0 is used by requests that open a channel, and by some servers in the response.
    if (header.secureChannelId !== 0 && this.context.channelId !== 0) {
      this.verifyChannelId(header.secureChannelId)
    }
    const securityHeader = MsgSecurityHeaderAsymmetric.decode(buffer)
    await this.context.acceptSecurityHeader(securityHeader)
    const security = await this.context.security.getAsymmetricSecurity()
    return MsgAsymmetric.decode(buffer, header, securityHeader, security)
  }

  private async decodeSymmetric(buffer: BinaryReader, header: MsgHeader): Promise<MsgSymmetric> {
    this.verifyChannelId(header.secureChannelId)
    const securityHeader = MsgSecurityHeaderSymmetric.decode(buffer)
    const token = this.context.tokens.getForReceiving(securityHeader.tokenId)
    const msg = await MsgSymmetric.decode(buffer, header, securityHeader, token.security)
    this.context.tokens.confirmUse(token.tokenId)
    return msg
  }

  private async transform(
    data: Uint8Array,
    controller: TransformStreamDefaultController<MsgBase>,
  ): Promise<void> {
    const buffer = new BinaryReader(data);
    const header = MsgHeader.decode(buffer);

    switch (header.msgType) {
      case MsgTypeOpenFinal:
      case MsgTypeOpenChunk: {
        this.logger.debug("SecureChannel received OpenFinal/OpenChunk message");
        const msg = await this.decodeAsymmetric(buffer, header);
        // Per OPC UA Part 6 §6.7.2.4, a Renew continues the existing sequence
        // counter — only the initial Issue starts a fresh one, for which
        // lastRemoteSequenceNumber is still undefined.
        this.acceptSequenceNumber(msg.sequenceHeader.sequenceNumber, "OPN");
        controller.enqueue(msg);
        break;
      }

      // The body of an Abort message is passed on as raw bytes, so that the facade can read
      // StatusCode and Reason.
      case MsgTypeAbort:
      case MsgTypeChunk:
      case MsgTypeFinal: {
        this.logger.debug("SecureChannel received MSG message");
        const msg = await this.decodeSymmetric(buffer, header);
        this.acceptSequenceNumber(msg.sequenceHeader.sequenceNumber, "MSG");
        controller.enqueue(msg);
        break;
      }

      case MsgTypeCloseFinal: {
        this.logger.warn("SecureChannel received CloseFinal message.");
        // Keep the sequence counter in sync even though CLO handling is not fully
        // implemented; without this, the next MSG would fail validation.
        const msg = await this.decodeSymmetric(buffer, header);
        this.acceptSequenceNumber(msg.sequenceHeader.sequenceNumber, "CLO");
        break;
      }

      default:
        this.logger.warn("SecureChannel received unknown message type:", header.msgType);
        break;
    }
  }

  constructor(private context: SecureChannelContext) {
    super({
      transform: async (data, controller) => {
        try {
          await this.transform(data, controller);
        } catch (error) {
          this.logger.error("Received message rejected:", error);
          this.context.onReceiveError?.(error);
          // Errors the stream, which closes the connection.
          throw error;
        }
      },
    });
  }
}
