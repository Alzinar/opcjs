import {
    areBytesEqual, createSessionNonce, isSessionNonceValid, signSessionData, splitCertificateChain, verifySessionSignature,
    ActivateSessionRequest, ActivateSessionResponse, ApplicationDescription, ApplicationTypeEnum,
    CancelRequest, CancelResponse, ChannelSecurity,
    CloseSessionRequest, CloseSessionResponse,
    Configuration, CreateSessionRequest, CreateSessionResponse, EndpointDescription, ExtensionObject,
    getLogger,
    ISecureChannel, LocalizedText, NodeId, ServiceError, SignatureData, SignedSoftwareCertificate, StatusCode,
    StatusCodeToString, UserIdentityToken,
} from "opcjs-base";
import { ServiceBase } from "./serviceBase";
import { waitAtMost } from "../waitAtMost.js";
import { CERTIFICATE_REQUIRED_STATUS_CODES, CertificateRequiredError } from "../sessions/certificateRequiredError.js";

/** How long to wait for the server to close a Session that could not be used, in milliseconds. */
const CLOSE_UNUSED_SESSION_TIMEOUT_MS = 5_000

/** Result of a successful CreateSession call. */
export type CreatedSession = {
    sessionId: number
    authToken: NodeId
    /** Endpoint the session uses. */
    endpoint: EndpointDescription
    /** All endpoints of the server. */
    serverEndpoints: EndpointDescription[]
    /** Nonce to sign when activating the session. */
    serverNonce: Uint8Array | null
}

export class SessionService extends ServiceBase {
    private logger = getLogger("services.SessionService");

    /**
     * Creates a new session on the server (OPC UA Part 4, Section 5.7.2).
     *
     * @param clientCertificate - Optional DER-encoded client certificate to include in
     *   the request. Pass `null` (default) for SecurityPolicy None without a cert.
     *   When the server rejects a `null`-cert request with a certificate-related status
     *   code, the caller should retry with a `Uint8Array` certificate (OPC UA 1.0
     *   fallback — see `CertificateRequiredError`).
     *   On a secured channel it must be the certificate of the channel.
     * @returns The session ID, authentication token, endpoints and server nonce.
     * @throws {CertificateRequiredError} when the server demands a client certificate.
     */
    async createSession(clientCertificate: Uint8Array | null = null): Promise<CreatedSession> {
        this.logger.debug("Creating session...");

        const clientDescription = new ApplicationDescription();
        clientDescription.applicationUri = this.configuration.applicationUri;
        clientDescription.productUri = this.configuration.productUri;
        clientDescription.applicationName = new LocalizedText(undefined, this.configuration.productName);
        clientDescription.applicationType = ApplicationTypeEnum.Client;
        clientDescription.gatewayServerUri = '';
        clientDescription.discoveryProfileUri = '';
        clientDescription.discoveryUrls = new Array<string>();

        const request = new CreateSessionRequest();
        request.requestHeader = this.createRequestHeader();
        request.clientDescription = clientDescription;
        request.serverUri = '';
        request.endpointUrl = this.secureChannel.getEndpointUrl();
        request.sessionName = '';
        // Without security the server has nothing to prove, so no nonce is needed.
        const security = this.secureChannel.getSecurity();
        const clientNonce = security.certificates ? createSessionNonce() : null;
        request.clientNonce = clientNonce;
        request.clientCertificate = clientCertificate ?? null;
        request.requestedSessionTimeout = 60000;
        request.maxResponseMessageSize = 0;


        this.logger.debug("Sending CreateSessionRequest...");
        const response = await this.secureChannel.issueServiceRequest(request);
        if (!response || !(response instanceof CreateSessionResponse)) {
            throw new Error("Invalid response type for CreateSessionRequest");
        }

        const castedResponse = response as CreateSessionResponse;
        if (!castedResponse || !castedResponse.sessionId || !castedResponse.authenticationToken) {
            throw new Error("CreateSessionResponse missing SessionId or AuthenticationToken");
        }

        const serviceResult = castedResponse.responseHeader?.serviceResult;
        if (serviceResult !== undefined && serviceResult !== StatusCode.Good) {
            if (CERTIFICATE_REQUIRED_STATUS_CODES.has(serviceResult)) {
                throw new CertificateRequiredError(serviceResult);
            }
            throw new Error(`CreateSessionRequest failed: ${StatusCodeToString(serviceResult)}`);
        }

        try {
            if (security.certificates && clientNonce) {
                await this.verifyServerIdentity(castedResponse, security, clientCertificate, clientNonce);
            }
            return this.readCreatedSession(castedResponse);
        } catch (error) {
            await this.recreate(castedResponse.authenticationToken).closeUnusedSession();
            throw error;
        }
    }

    /** Selects the endpoint of the created Session that the client is connected to. */
    private readCreatedSession(response: CreateSessionResponse): CreatedSession {
        // The URL the client actually used to connect.
        const clientConnectionUrl = new URL(this.secureChannel.getEndpointUrl())
        const securityMode = this.secureChannel.getSecurityMode()
        const securityPolicyUri = this.secureChannel.getSecurityPolicy()

        // OPC UA Part 4, Section 5.4.4.2: Clients should be prepared to replace
        // the HostName and port returned in the EndpointDescription with the
        // HostName or IP address and port they used to call GetEndpoints. This
        // handles NAT/load-balancer scenarios where the server advertises internal
        // addresses that are unreachable by the client.
        const normalizeEndpointUrl = (serverEndpointUrl: string): URL => {
            const url = new URL(serverEndpointUrl)
            url.hostname = clientConnectionUrl.hostname
            url.port = clientConnectionUrl.port
            return url
        }

        // Some servers prefix the transport scheme with "opc." (e.g. "opc.wss:",
        // per OPC UA Part 6), others report the bare WebSocket scheme (e.g.
        // open62541's "wss:") — strip it from both sides so either form matches.
        const stripOpcSchemePrefix = (protocol: string): string => protocol.replace(/^opc\./, '')

        // Match on protocol and path only; host and port are normalized away so
        // that internally-addressed endpoints are still found.
        const serverEndpoint = response.serverEndpoints?.find(currentEndpoint => {
            const normalized = normalizeEndpointUrl(currentEndpoint.endpointUrl as string)
            return stripOpcSchemePrefix(normalized.protocol) === stripOpcSchemePrefix(clientConnectionUrl.protocol)
                && normalized.pathname === clientConnectionUrl.pathname
                && currentEndpoint.securityMode === securityMode
                && currentEndpoint.securityPolicyUri === securityPolicyUri
        })

        if (!serverEndpoint) {
            throw new Error(`Server endpoint ${clientConnectionUrl.toString()} not found in CreateSessionResponse`)
        }

        // Replace the server-reported host and port with the client's actual
        // connection address so downstream code uses the correct URL.
        serverEndpoint.endpointUrl = normalizeEndpointUrl(serverEndpoint.endpointUrl as string).toString()

        this.logger.debug("Session created with id:", response.sessionId.identifier);
        return {
            sessionId: response.sessionId.identifier as number,
            authToken: response.authenticationToken,
            endpoint: serverEndpoint,
            serverEndpoints: response.serverEndpoints ?? [],
            serverNonce: response.serverNonce ?? null,
        };
    }

    /**
     * Checks that the session was created by the owner of the certificate that secures the
     * channel (OPC UA Part 4, Sections 5.7.2 and 6.1.8).
     */
    private async verifyServerIdentity(
        response: CreateSessionResponse,
        security: ChannelSecurity,
        clientCertificate: Uint8Array | null,
        clientNonce: Uint8Array,
    ): Promise<void> {
        const channelCertificate = security.certificates?.remoteCertificate ?? new Uint8Array(0);
        const [serverCertificate] = splitCertificateChain(response.serverCertificate ?? new Uint8Array(0));
        if (!areBytesEqual(serverCertificate, channelCertificate)) {
            throw new Error("The server certificate of the Session differs from the one of the SecureChannel");
        }
        if (!isSessionNonceValid(response.serverNonce)) {
            throw new Error("The server nonce in CreateSessionResponse has an invalid length");
        }
        const sentCertificate = clientCertificate ?? new Uint8Array(0);
        if (!await verifySessionSignature(security, response.serverSignature, sentCertificate, clientNonce)) {
            throw new Error("The server signature in CreateSessionResponse is invalid");
        }
    }

    /**
     * Activates an existing session using the supplied identity token (OPC UA Part 4, Section 5.7.3).
     * @param identityToken - User identity token (anonymous, username/password, certificate, or issued token).
     * @param serverNonce - Last nonce received from the server. Signing it proves that this client
     *   owns its certificate; not needed for SecurityPolicy None.
     * @returns The nonce for the next activation.
     */
    async activateSession(identityToken: UserIdentityToken, serverNonce: Uint8Array | null = null): Promise<Uint8Array | null> {
        const security = this.secureChannel.getSecurity();

        // Only tokens with an own key are signed, and none of the supported types has one.
        const userTokenSignature = new SignatureData();
        userTokenSignature.algorithm = null;
        userTokenSignature.signature = null;

        const request = new ActivateSessionRequest();
        request.requestHeader = this.createRequestHeader();
        request.clientSignature = await signSessionData(security, serverNonce ?? new Uint8Array(0));
        request.clientSoftwareCertificates = new Array<SignedSoftwareCertificate>();
        request.localeIds = ['en-US'];
        request.userIdentityToken = ExtensionObject.newBinary(identityToken);
        request.userTokenSignature = userTokenSignature;

        this.logger.debug("Sending ActivateSessionRequest...");
        const activateResponse = await this.secureChannel.issueServiceRequest(request) as ActivateSessionResponse;

        const activateResult = activateResponse?.responseHeader?.serviceResult;
        if (activateResult !== undefined && activateResult !== StatusCode.Good) {
            throw new ServiceError(`ActivateSessionRequest failed: ${StatusCodeToString(activateResult)}`, activateResult);
        }

        const newServerNonce = activateResponse?.serverNonce ?? null;
        if (security.certificates && !isSessionNonceValid(newServerNonce)) {
            throw new Error("The server nonce in ActivateSessionResponse has an invalid length");
        }

        this.logger.debug("Session activated.");
        return newServerNonce;
    }

    /**
     * Sends a CancelRequest to the server asking it to abandon the pending
     * service request identified by `requestHandle` (OPC UA Part 4, Section 5.7.5).
     *
     * The server makes a best-effort attempt to cancel matching requests.
     * Cancelled requests complete with a status of `BadRequestCancelledByClient`.
     *
     * @param requestHandle - The `requestHeader.requestHandle` value of the pending
     *   request to cancel. Pass `0` to attempt to cancel all outstanding requests
     *   (server behaviour for handle 0 is implementation-specific).
     * @returns The number of pending requests that were actually cancelled
     *   (`CancelResponse.cancelCount`).
     */
    async cancel(requestHandle: number): Promise<number> {
        this.logger.debug(`Sending CancelRequest for requestHandle ${requestHandle}...`);

        const request = new CancelRequest();
        request.requestHeader = this.createRequestHeader();
        request.requestHandle = requestHandle;

        const response = await this.secureChannel.issueServiceRequest(request) as CancelResponse;

        const result = response?.responseHeader?.serviceResult;
        if (result !== undefined && result !== StatusCode.Good) {
            throw new Error(`CancelRequest failed: ${StatusCodeToString(result)}`);
        }

        const cancelCount = response?.cancelCount ?? 0;
        this.logger.debug(`CancelRequest completed; cancelCount = ${cancelCount}.`);
        return cancelCount;
    }

    /**
     * Closes the current session on the server (OPC UA Part 4, Section 5.7.4).
     * @param deleteSubscriptions - When true the server deletes all Subscriptions
     *   associated with this Session, freeing their resources immediately.
     *   Pass false to keep Subscriptions alive for transfer to another Session.
     */
    async closeSession(deleteSubscriptions: boolean): Promise<void> {
        this.logger.debug('Sending CloseSessionRequest...')

        const request = new CloseSessionRequest()
        request.requestHeader = this.createRequestHeader()
        request.deleteSubscriptions = deleteSubscriptions

        const response = await this.secureChannel.issueServiceRequest(request) as CloseSessionResponse

        const result = response?.responseHeader?.serviceResult
        if (result !== undefined && result !== StatusCode.Good) {
            throw new Error(`CloseSession failed: ${StatusCodeToString(result)}`)
        }

        this.logger.debug('Session closed.')
    }

    /**
     * Closes a Session that could not be used, so that it does not stay open on the server until it
     * times out. Never fails and never takes long, since the reason why the Session could not be
     * used is what matters to the caller.
     */
    async closeUnusedSession(): Promise<void> {
        await waitAtMost(CLOSE_UNUSED_SESSION_TIMEOUT_MS, this.closeSession(true).catch((error: unknown) => {
            this.logger.debug('CloseSession failed:', error)
        }))
    }

    recreate(authToken: NodeId): SessionService {
        return new SessionService(authToken, this.secureChannel, this.configuration)
    }

    constructor(authToken: NodeId, secureChannel: ISecureChannel, private configuration: Configuration) {
        super(authToken, secureChannel)
    }
}