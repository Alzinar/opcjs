import { BinaryReader } from "../../codecs/binary/binaryReader";
import { BinaryWriter } from "../../codecs/binary/binaryWriter";
import { ChunkSecurity } from "../../cryption/chunkSecurity";
import { MsgBase } from "./msgBase";
import { MsgHeader } from "./msgHeader";
import { MsgSecurityHeaderSymmetric } from "./msgSecurityHeaderSymmetric";
import { MsgSequenceHeader } from "./msgSequenceHeader";

// https://reference.opcfoundation.org/Core/Part6/v105/docs/6.7.2
export class MsgSymmetric extends MsgBase {
    static async decode(
        buffer: BinaryReader,
        header: MsgHeader,
        securityHeader: MsgSecurityHeaderSymmetric,
        security: ChunkSecurity,
    ): Promise<MsgSymmetric> {
        const { sequenceHeader, body } = await MsgBase.decodePayload(buffer, security);
        return new MsgSymmetric(header, securityHeader, sequenceHeader, body);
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
