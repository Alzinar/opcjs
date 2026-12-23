import { MessageSecurityModeEnum } from "../schema/enums.js";
import { ChannelSecurity } from "../security/channelSecurity.js";
import { IOpcType } from "../types/iOpcType.js";

export interface ISecureChannel {
    getSecurityPolicy(): string;
    getSecurityMode(): MessageSecurityModeEnum;
    /** Policy, mode and certificates of the channel, e.g. to calculate Session signatures. */
    getSecurity(): ChannelSecurity;
    getEndpointUrl(): string;

    /**
     * Time to wait for a response that requests should send as `RequestHeader.timeoutHint`, in
     * milliseconds. 0 means no limit. Default: `DEFAULT_REQUEST_TIMEOUT_MS`.
     */
    readonly requestTimeoutMs?: number;

    /**
     * Whether requests are not sent any more, because the channel was closed or lost. If it is not
     * known, a request that fails has to be treated as one that may have reached the server.
     */
    readonly isClosed?: boolean;

    /** Fails with a `RequestTimeoutError` after the `timeoutHint` in the header of the request. */
    issueServiceRequest(request: IOpcType): Promise<IOpcType>;
}