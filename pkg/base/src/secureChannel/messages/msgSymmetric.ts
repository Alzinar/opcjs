import { BinaryReader } from "../../codecs/binary/binaryReader";
import { BinaryWriter } from "../../codecs/binary/binaryWriter";
import type { ChunkProtection } from "../../cryption/chunkProtection";
import { MsgBase } from "./msgBase";
import { MsgHeader } from "./msgHeader";
import { MsgSecurityHeaderSymmetric } from "./msgSecurityHeaderSymmetric";
import { MsgSequenceHeader } from "./msgSequenceHeader";

// https://reference.opcfoundation.org/Core/Part6/v105/docs/6.7.2
export class MsgSymmetric extends MsgBase {
    /**
     * @param lastSequenceNumber - SequenceNumber of the previous chunk of this direction.
     */
    static async decode(
        buffer: BinaryReader,
        header: MsgHeader,
        securityHeader: MsgSecurityHeaderSymmetric,
        security: ChunkProtection,
        lastSequenceNumber = 0,
    ): Promise<MsgSymmetric> {
        const { sequenceHeader, body } = await MsgBase.decodePayload(buffer, security, {
            tokenId: securityHeader.tokenId,
            lastSequenceNumber,
        });
        return new MsgSymmetric(header, securityHeader, sequenceHeader, body);
    }

    protected override getTokenId(): number {
        return this.securityHeader.tokenId;
    }

    protected override encodeSecurityHeader(buffer: BinaryWriter): void {
        this.securityHeader.encode(buffer);
    }

    constructor(
        header: MsgHeader,
        public securityHeader: MsgSecurityHeaderSymmetric,
        sequenceHeader: MsgSequenceHeader,
        body: unknown,
    ) {
        super(header, sequenceHeader, body);
    }
}
