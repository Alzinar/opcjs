import { MessageSecurityModeEnum } from "../schema/enums.js";
import { ChannelSecurity } from "../security/channelSecurity.js";
import { IOpcType } from "../types/iOpcType.js";

export interface ISecureChannel {
    getSecurityPolicy(): string;
    getSecurityMode(): MessageSecurityModeEnum;
    /** Policy, mode and certificates of the channel, e.g. to calculate Session signatures. */
    getSecurity(): ChannelSecurity;
    getEndpointUrl(): string;

    issueServiceRequest(request: IOpcType): Promise<IOpcType>;
}