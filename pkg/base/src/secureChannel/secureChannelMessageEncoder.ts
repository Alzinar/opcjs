import { MsgBase } from "./messages/msgBase";
import { MsgAsymmetric } from "./messages/msgAsymmetric";
import { MsgSecurityHeaderSymmetric } from "./messages/msgSecurityHeaderSymmetric";
import { MsgSymmetric } from "./messages/msgSymmetric";
import { MsgTypeCloseFinal } from "./messages/msgType";
import { SecureChannelContext } from "./secureChannelContext";

/**
 * Framing-only transform for pipe use.
 *
 * Accepts messages with pre-encoded binary bodies, secures them and emits the framed bytes.
 * This is the last step in which the order of chunks is fixed, so sequence numbers and the
 * SecurityToken are assigned here.
 * Pipe the output directly to the wire transport.
 * No request/response correlation is performed — use {@link SecureChannelFacade}
 * for that. Pair with {@link BinaryEncoderTransform} upstream:
 *
 * ```ts
 * requestStream
 *   .pipeThrough(new SecureChannelTypeEncoder(config.encoder))
 *   .pipeThrough(new SecureChannelMesssageEncoder(context))
 *   .pipeTo(wsSendable);
 * ```
 */
export class SecureChannelMessageEncoder extends TransformStream<MsgBase, Uint8Array> {
  constructor(context: SecureChannelContext) {
    super({
      async transform(msg, controller) {
        msg.sequenceHeader.sequenceNumber = context.nextSequenceNumber();

        if (msg instanceof MsgAsymmetric) {
          controller.enqueue(await msg.encode(await context.security.getAsymmetricSecurity()));
        } else if (msg instanceof MsgSymmetric) {
          const { tokenId, security } = context.tokens.getForSending();
          msg.securityHeader = new MsgSecurityHeaderSymmetric(tokenId);
          controller.enqueue(await msg.encode(security));
          if (msg.header.msgType === MsgTypeCloseFinal) {
            // Nothing follows this message, so the keys are not needed any more.
            context.tokens.clear();
          }
        }
      },
    });
  }
}
