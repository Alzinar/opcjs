import { BinaryReader } from "../../codecs/binary/binaryReader";
import { BinaryWriter } from "../../codecs/binary/binaryWriter";
import { ChunkSecurity } from "../../cryption/chunkSecurity";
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
        security: ChunkSecurity,
    ): Promise<{ sequenceHeader: MsgSequenceHeader, body: Uint8Array }> {
        const headerLength = buffer.getPosition();
        buffer.rewind();
        const payload = new BinaryReader(await security.open(buffer.readRemainingBytes(), headerLength));
        return {
            sequenceHeader: MsgSequenceHeader.decode(payload),
            body: payload.readRemainingBytes(),
        };
    }

    /** Encodes and secures the chunk. The body must be encoded already. */
    public async encode(security: ChunkSecurity): Promise<Uint8Array> {
        const headers = new BinaryWriter();
        this.header.encode(headers);
        this.encodeSecurityHeader(headers);

        const payload = new BinaryWriter();
        this.sequenceHeader.encode(payload);
        payload.writeBytes(this.body as Uint8Array); // todo: will not work for non-binary body

        return security.secure(headers.getData(), payload.getData());
    }

    protected abstract encodeSecurityHeader(buffer: BinaryWriter): void;

    constructor(public header: MsgHeader, public sequenceHeader: MsgSequenceHeader, public body: unknown) {}
}
