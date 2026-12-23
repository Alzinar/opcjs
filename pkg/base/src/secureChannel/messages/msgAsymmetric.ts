import { BinaryReader } from "../../codecs/binary/binaryReader";
import { BinaryWriter } from "../../codecs/binary/binaryWriter";
import { ChunkSecurity } from "../../cryption/chunkSecurity";
import { MsgBase } from "./msgBase";
import { MsgHeader } from "./msgHeader";
import { MsgSecurityHeaderAsymmetric } from "./msgSecurityHeaderAsymmetric";
import { MsgSequenceHeader } from "./msgSequenceHeader";

// https://reference.opcfoundation.org/Core/Part6/v105/docs/6.7.2
export class MsgAsymmetric extends MsgBase {
    static async decode(
        buffer: BinaryReader,
        header: MsgHeader,
        securityHeader: MsgSecurityHeaderAsymmetric,
        security: ChunkSecurity,
    ): Promise<MsgAsymmetric> {
        const { sequenceHeader, body } = await MsgBase.decodePayload(buffer, security);
        return new MsgAsymmetric(header, securityHeader, sequenceHeader, body);
    }

    protected override encodeSecurityHeader(buffer: BinaryWriter): void {
        this.securityHeader.encode(buffer);
    }

    constructor(
        header: MsgHeader,
        public securityHeader: MsgSecurityHeaderAsymmetric,
        sequenceHeader: MsgSequenceHeader,
        body: unknown,
    ) {
        super(header, sequenceHeader, body);
    }
}
