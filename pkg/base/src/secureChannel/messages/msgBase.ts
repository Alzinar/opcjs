import { BinaryReader } from "../../codecs/binary/binaryReader";
import { BinaryWriter } from "../../codecs/binary/binaryWriter";
import type { ChunkPosition, ChunkProtection } from "../../cryption/chunkProtection";
import { MsgHeader } from "./msgHeader";
import { MsgSequenceHeader } from "./msgSequenceHeader";

/** A MessageChunk of OPC UA Secure Conversation (OPC 10000-6 §6.7.2). */
export abstract class MsgBase {
    /**
     * Removes the security of the chunk in `buffer`, whose headers have been read already.
     *
     * @throws {SecurityChecksFailedError} If the chunk was not secured with the expected keys.
     */
    protected static async decodePayload(
        buffer: BinaryReader,
        security: ChunkProtection,
        position: ChunkPosition,
    ): Promise<{ sequenceHeader: MsgSequenceHeader, body: Uint8Array }> {
        const headerLength = buffer.getPosition();
        buffer.rewind();
        const payload = new BinaryReader(
            await security.open(buffer.readRemainingBytes(), headerLength, position),
        );
        return {
            sequenceHeader: MsgSequenceHeader.decode(payload),
            body: payload.readRemainingBytes(),
        };
    }

    /**
     * Encodes and secures the chunk. The body must be encoded already, and the sequence number must
     * be final.
     */
    public async encode(security: ChunkProtection): Promise<Uint8Array> {
        const headers = new BinaryWriter();
        this.header.encode(headers);
        this.encodeSecurityHeader(headers);

        const payload = new BinaryWriter();
        this.sequenceHeader.encode(payload);
        payload.writeBytes(this.body as Uint8Array); // todo: will not work for non-binary body

        return security.secure(headers.getData(), payload.getData(), {
            tokenId: this.getTokenId(),
            // The sequence number before this one. A chunk with the number 0 follows on the highest
            // one, since the first chunk of a channel is always an OpenSecureChannel message.
            lastSequenceNumber: (this.sequenceHeader.sequenceNumber - 1) >>> 0,
        });
    }

    /** TokenId in the security header, or 0 if it has none. */
    protected abstract getTokenId(): number;

    protected abstract encodeSecurityHeader(buffer: BinaryWriter): void;

    constructor(public header: MsgHeader, public sequenceHeader: MsgSequenceHeader, public body: unknown) {}
}
