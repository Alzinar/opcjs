import { EndpointDescription, IssuedIdentityToken, NodeId, UserIdentityToken, UserTokenTypeEnum } from "opcjs-base";
import type { ActivationData } from "./activationData";
import { IssuerConfiguration } from "../configuration/issuerConfiguration";
import { SessionService } from "../services/sessionService";
import { UserIdentity } from "../userIdentity";
import { omitAlgorithmOfLongPassword, protectUserToken, selectTokenPolicy } from "./userTokenProtection";

export class Session {
    async activateSession(identity: UserIdentity): Promise<void> {
        // Work on a copy: the identity is used again on reconnect and must keep its clear-text secret.
        const identityToken = identity.getUserIdentityToken();
        const token = Object.assign(Object.create(Object.getPrototypeOf(identityToken)), identityToken) as UserIdentityToken;
        const tokenType = identity.getTokenType();
        const tokenPolicy = selectTokenPolicy(this.endpoint, tokenType);
        if (!tokenPolicy) {
            throw new Error(`UserIdentityToken of type ${tokenType} not supported by server`);
        }
        token.policyId = tokenPolicy.policyId;

        if (tokenType === UserTokenTypeEnum.IssuedToken) {
            if (!tokenPolicy.issuerEndpointUrl) {
                throw new Error("IssuerEndpointUrl not defined for IssuedToken");
            }
            const issuerEndpointUrl = JSON.parse(tokenPolicy.issuerEndpointUrl)
            const issuerConfig = IssuerConfiguration.newFrom(issuerEndpointUrl);

            const issuerLoginCallback = identity.getIssuerLoginCallback();
            const tokenData = await issuerLoginCallback(issuerConfig);

            const issuerToken = token as IssuedIdentityToken;
            issuerToken.tokenData = new TextEncoder().encode(tokenData.json);
        }

        const { serverNonce, serverEphemeralKey } = this.activationData;
        const secretFormat = await protectUserToken(
            token, tokenPolicy, this.endpoint, serverNonce, {
                sender: this.sessionServices.getLocalIdentity(),
                serverEphemeralKey,
                allowUnencryptedUserTokens: this.allowUnencryptedUserTokens,
            },
        );
        try {
            await this.activate(token);
        } catch (error) {
            if (!omitAlgorithmOfLongPassword(token, secretFormat, error)) {
                throw error;
            }
            await this.activate(token);
        }
        if (secretFormat === 'eccEncryptedSecret' && this.activationData.serverEphemeralKey === serverEphemeralKey) {
            // The server accepts a key only once, and did not return a new one.
            this.activationData = { ...this.activationData, serverEphemeralKey: undefined };
        }
    }

    private async activate(token: UserIdentityToken): Promise<void> {
        const received = await this.sessionServices.activateSession(token, this.activationData);
        this.activationData = {
            ...this.activationData,
            serverNonce: received.serverNonce,
            serverEphemeralKey: received.serverEphemeralKey ?? this.activationData.serverEphemeralKey,
        };
    }

    getAuthToken(): NodeId {
        return this.authToken;
    }

    getSessionId(): number {
        return this.sessionId;
    }

    getEndpoint(): EndpointDescription {
        return this.endpoint;
    }

    /** What is needed to activate the session again, e.g. on another channel. */
    getActivationData(): ActivationData {
        return this.activationData;
    }

    /**
     * Switches the active user identity for this session by calling ActivateSession with
     * a new identity token (OPC UA Part 4, Section 5.7.3 — Session Client Impersonate
     * conformance unit).
     *
     * The server re-evaluates authorisation for the session under the new identity.
     * All existing Subscriptions and MonitoredItems are preserved; only the security
     * context changes.
     *
     * @param identity - The new user identity to apply to the session.
     * @throws When the server returns a non-Good ServiceResult (e.g. `BadIdentityTokenRejected`
     *   or `BadUserAccessDenied`).
     */
    async impersonate(identity: UserIdentity): Promise<void> {
        await this.activateSession(identity)
    }

    /**
     * Closes the session on the server (OPC UA Part 4, Section 5.7.4).
     * @param deleteSubscriptions - When true the server deletes all Subscriptions
     *   tied to this Session. Defaults to true.
     */
    async close(deleteSubscriptions = true): Promise<void> {
        await this.sessionServices.closeSession(deleteSubscriptions)
    }

    constructor(
        public sessionId: number,
        private authToken: NodeId,
        private endpoint: EndpointDescription,
        private sessionServices: SessionService,
        private activationData: ActivationData = {},
        private allowUnencryptedUserTokens = false) { }
}
