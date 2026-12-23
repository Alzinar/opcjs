
import { getLogger } from "../utils/logger/loggerProvider";
import { MsgBase } from "./messages/msgBase";
import { MsgHeader } from "./messages/msgHeader";
import { MsgSecurityHeaderSymmetric } from "./messages/msgSecurityHeaderSymmetric";
import { MsgSequenceHeader } from "./messages/msgSequenceHeader";
import { MsgSymmetric } from "./messages/msgSymmetric";
import {
    MsgTypeChunk,
    MsgTypeFinal,
} from "./messages/msgType";
import { SecureChannelContext } from "./secureChannelContext";


export class SecureChannelChunkWriter extends TransformStream<MsgBase, MsgBase> {
    private logger = getLogger("secureChannel.SecureChannelChunkWriter");

    private transform(
        msg: MsgBase,
        controller: TransformStreamDefaultController<MsgBase>,
    ): void {

        const msgSymmetric = msg as MsgSymmetric;
        if (msgSymmetric) {
            switch (msg.header.msgType) {

                case MsgTypeFinal: {
                    this.logger.debug("Received Final message");

                    // The block, padding and signature overhead is the same for every token of
                    // a channel; the payload also contains the sequence header of the chunk.
                    const maxPayloadSize =
                        this.context.tokens.getForSending().security.getMaxPayloadLength(
                            this.context.maxSendBufferSize,
                            MsgHeader.Size + MsgSecurityHeaderSymmetric.Size,
                        ) - MsgSequenceHeader.Size

                    const data = msgSymmetric.body as Uint8Array
                    const numChunks = Math.ceil(data.byteLength / maxPayloadSize)

                    if (numChunks > 1) {
                        this.logger.debug(`Message body exceeds max chunk size, splitting into ${numChunks} chunks.`)

                        // Emit the N-1 intermediate chunks. The sequence numbers are placeholders:
                        // SecureChannelMessageEncoder assigns them in sending order.
                        for (let i = 0; i < numChunks - 1; i++) {
                            const chunkMsg = new MsgSymmetric(
                                // messageSize=0 is a placeholder: ChunkSecurity.secure() fills in the actual size.
                                new MsgHeader(MsgTypeChunk, 0, msgSymmetric.header.secureChannelId),
                                msgSymmetric.securityHeader,
                                new MsgSequenceHeader(0, msgSymmetric.sequenceHeader.requestId),
                                data.subarray(i * maxPayloadSize, (i + 1) * maxPayloadSize),
                            )
                            this.logger.trace(
                                `Enqueuing chunk ${i + 1}/${numChunks} with size ${(chunkMsg.body as Uint8Array).byteLength} bytes.`,
                            )
                            controller.enqueue(chunkMsg)
                        }

                        // The final message carries the last slice.
                        msg.body = data.subarray((numChunks - 1) * maxPayloadSize)
                    }

                    break
                }

                default:
                    break
            }
        }

        this.logger.trace(`Enqueuing final message with body size ${(msg.body as Uint8Array).byteLength} bytes.`)
        controller.enqueue(msg)
    }

    constructor(private context: SecureChannelContext) {
        super({
            transform: (data, controller) => this.transform(data, controller),
        })
    }
}
