import {
  ActivateSessionRequest,
  ActivateSessionResponse,
  areBytesEqual,
  certificateMatchesApplicationUri,
  ChannelSecurity,
  CloseSessionRequest,
  CloseSessionResponse,
  CreateSessionRequest,
  createEphemeralKeyError,
  createEphemeralKeyResponse,
  createServerSignature,
  CreateSessionResponse,
  createSessionNonce,
  getRequestedKeyPolicyUri,
  isSessionNonceValid,
  MessageSecurityModeEnum,
  NodeId,
  parseCertificate,
  splitCertificateChain,
  StatusCode,
  getLogger,
} from 'opcjs-base'
import type { EphemeralKeyPair, ExtensionObject, ILogger, RequestHeader, ServiceFault } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import type { ServerDiagnostics } from '../diagnostics/serverDiagnostics.js'
import { AuthenticationError } from '../security/anonymousAuthenticator.js'
import { isUserNameToken } from '../security/userAuthenticator.js'
import { SessionError } from '../sessions/sessionManager.js'
import type { SessionManager } from '../sessions/sessionManager.js'
import type { SubscriptionManager } from '../subscription/subscriptionManager.js'
import { makeEndpointDescriptions } from './endpointDescriptions.js'
import { makeResponseHeader, makeServiceFault } from './responseHeader.js'

/**
 * Handles the three session lifecycle requests:
 * `CreateSession`, `ActivateSession`, and `CloseSession`.
 *
 * @see OPC UA Part 4 §5.6
 */
export class SessionService {
  private readonly logger: ILogger

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly config: ConfigurationServer,
    private endpointUrls: readonly string[],
    private readonly subscriptionManager?: SubscriptionManager,
    private readonly diagnostics?: ServerDiagnostics,
  ) {
    this.logger = getLogger('services.SessionService')
  }

  /** Updates the endpoint URLs after the listeners have bound to OS-assigned ports. */
  updateEndpointUrls(urls: readonly string[]): void {
    this.endpointUrls = urls
  }

  /**
   * Handles `CreateSessionRequest`.
   *
   * Creates a new (non-activated) session with a unique `sessionId` and a secret
   * `authenticationToken`.  Returns the server's endpoint description array
   * so the client can verify it connected to the right server.
   *
   * Does not require an existing session; callable without authentication.
   * On a secured channel, the response proves possession of the server
   * certificate by signing the client's certificate and nonce.
   *
   * @see OPC UA Part 4 §5.6.2
   */
  async createSession(
    request: CreateSessionRequest,
    channelId: number,
    security = ChannelSecurity.none,
  ): Promise<CreateSessionResponse> {
    const requestHandle = request.requestHeader?.requestHandle ?? 0

    if (security.mode === MessageSecurityModeEnum.None && !this.config.allowSecurityPolicyNone) {
      throw new SessionError(
        'Sessions without security are not allowed',
        StatusCode.BadSecurityPolicyRejected,
      )
    }
    if (security.certificates) {
      this.verifyCreateSessionRequest(request, security.certificates.remoteCertificate)
    }

    // On a secured channel the certificate has to be the one the channel uses. Without security
    // it is only informative (Security Admin – Certificate Management, OPC 10000-6 §6.2).
    const serverCertificate =
      security.certificates?.local.certificate ??
      (await this.readStoredCertificate())
    const nonces = {
      clientNonce: request.clientNonce ?? new Uint8Array(0),
      serverNonce: createSessionNonce(),
    }
    const serverSignature = await createServerSignature(security, nonces)
    const isKeyRequested = getRequestedKeyPolicyUri(request.requestHeader?.additionalHeader) !== undefined
    const isKeyAllowed = isKeyPolicyValid(request.requestHeader, security)
    const newKey = isKeyRequested && isKeyAllowed ? await createSignedKey(security) : undefined
    const additionalHeader = isKeyAllowed
      ? newKey?.additionalHeader
      : createEphemeralKeyError(StatusCode.BadSecurityPolicyRejected)
    const serverEndpoints = await makeEndpointDescriptions(this.config, this.endpointUrls)

    // Created last, so that a failure above does not leave an unusable session behind.
    const session = this.sessionManager.createSession(
      channelId,
      request.requestedSessionTimeout ?? this.config.maxSessionTimeoutMs,
      security,
      nonces,
      request.clientDescription?.applicationUri ?? '',
    )
    session.ephemeralKey = newKey?.keyPair
    this.diagnostics?.onSessionCreated(session, request)

    const response = new CreateSessionResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    response.responseHeader.additionalHeader = additionalHeader ?? response.responseHeader.additionalHeader
    response.sessionId = session.sessionId
    response.authenticationToken = session.authenticationToken
    response.revisedSessionTimeout = session.revisedTimeoutMs
    response.serverNonce = session.serverNonce
    response.serverCertificate = serverCertificate
    response.serverEndpoints = serverEndpoints
    response.serverSoftwareCertificates = []
    response.serverSignature = serverSignature
    response.maxRequestMessageSize = 0

    this.logger.debug(
      `Session created: ${session.sessionId.toString()} (channel=${channelId})`,
    )

    return response
  }

  /** Without security the certificate is only informative, so a failure must not prevent the session. */
  private async readStoredCertificate(): Promise<Uint8Array | null> {
    try {
      return (await this.config.certificateStore?.getOwn())?.certificate ?? null
    } catch (error) {
      this.logger.error('The own certificate cannot be read, so it is not sent to the client:', error)
      return null
    }
  }

  /**
   * Handles `ActivateSessionRequest`.
   *
   * Validates the identity token and binds the session to the supplied channel.
   * Returns a fresh `serverNonce`. On a secured channel, the client has to
   * prove possession of its certificate by signing the server's certificate
   * and last nonce.
   *
   * Returns a `ServiceFault` if the activation fails (§5.3). The channel and the session stay
   * usable, so that the client can try again, e.g. with another identity token.
   *
   * Bypasses full-activation check — the session must *exist* but need not be
   * activated yet (first ActivateSession after CreateSession).
   *
   * @param clientAddress - network address of the client, if it is known
   * @see OPC UA Part 4 §5.6.3
   */
  async activateSession(
    request: ActivateSessionRequest,
    channelId: number,
    security = ChannelSecurity.none,
    clientAddress?: string,
  ): Promise<ActivateSessionResponse | ServiceFault> {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const authToken = request.requestHeader?.authenticationToken ?? new NodeId()

    try {
      await this.sessionManager.verifyClientSignature(authToken, request.clientSignature, security)
      if (!isKeyPolicyValid(request.requestHeader, security)) {
        throw new SessionError(
          'The SecurityPolicy for user tokens is not supported on this channel',
          StatusCode.BadSecurityPolicyRejected,
        )
      }
      // Before the activation, so that a failure leaves the session unchanged.
      const isKeyRequested = getRequestedKeyPolicyUri(request.requestHeader?.additionalHeader) !== undefined
      // A password uses up the last key, so the client needs another one (OPC UA Part 6 §6.8.2).
      const newKey =
        isKeyRequested || isUserNameToken(request.userIdentityToken)
          ? await createSignedKey(security)
          : undefined
      const session = await this.sessionManager.activateSession(
        authToken,
        request.userIdentityToken,
        channelId,
        security,
        clientAddress,
      )
      this.subscriptionManager?.onChannelChanged(authToken, channelId)
      session.ephemeralKey = newKey?.keyPair ?? session.ephemeralKey
      this.diagnostics?.onSessionActivated(session, request)

      const response = new ActivateSessionResponse()
      response.responseHeader = makeResponseHeader(requestHandle)
      response.responseHeader.additionalHeader =
        newKey?.additionalHeader ?? response.responseHeader.additionalHeader
      response.serverNonce = session.serverNonce
      response.results = []
      response.diagnosticInfos = []

      this.logger.debug(`Session activated: ${session.sessionId.toString()}`)
      return response
    } catch (err) {
      if (!(err instanceof SessionError || err instanceof AuthenticationError)) {
        this.logger.error(`Session not activated (channel=${channelId}):`, err)
        return makeServiceFault(requestHandle, StatusCode.BadUnexpectedError)
      }
      this.logger.warn(`Session not activated (channel=${channelId}): ${err.message}`)
      return makeServiceFault(requestHandle, err.statusCode)
    }
  }

  /**
   * Handles `CloseSessionRequest`.
   *
   * Closes the session identified by the `authenticationToken` in the request
   * header, which need not be activated.  The dispatcher must have checked before
   * that it belongs to the channel of the request.
   *
   * @see OPC UA Part 4 §5.6.4
   */
  closeSession(request: CloseSessionRequest): CloseSessionResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const authToken = request.requestHeader?.authenticationToken ?? new NodeId()

    this.subscriptionManager?.endSession(authToken, { deleteSubscriptions: request.deleteSubscriptions })
    this.sessionManager.closeSession(authToken)

    const response = new CloseSessionResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    return response
  }

  // ── private helpers ─────────────────────────────────────────────────────

  /**
   * Checks the certificate and nonce of a client on a secured channel
   * (OPC UA Part 4 §5.7.2.1 and §5.7.2.2).
   */
  private verifyCreateSessionRequest(
    request: CreateSessionRequest,
    remoteCertificate: Uint8Array,
  ): void {
    if (!isSameCertificate(request.clientCertificate, remoteCertificate)) {
      throw new SessionError(
        'The client certificate differs from the one of the SecureChannel',
        StatusCode.BadSecurityChecksFailed,
      )
    }
    const applicationUri = request.clientDescription?.applicationUri ?? ''
    if (!certificateMatchesApplicationUri(parseCertificate(remoteCertificate), applicationUri)) {
      throw new SessionError(
        'The client certificate was not issued for the applicationUri of the client',
        StatusCode.BadCertificateUriInvalid,
      )
    }
    if (!isSessionNonceValid(request.clientNonce)) {
      throw new SessionError('The client nonce has an invalid length', StatusCode.BadNonceInvalid)
    }
  }
}

/**
 * Whether the SecurityPolicy that a client wants to encrypt user tokens with is usable, if it names
 * one. The certificate of the channel has to sign the ephemeral key, and the policy must use the same
 * algorithms as the channel, so only the policy of the channel is (OPC UA Part 6 §6.8.2). Channels
 * without ephemeral keys ignore the parameter.
 */
function isKeyPolicyValid(header: RequestHeader | undefined, { policy }: ChannelSecurity): boolean {
  const policyUri = getRequestedKeyPolicyUri(header?.additionalHeader)
  return !policy.enhancements || policyUri === undefined || policyUri === policy.uri
}

/** An ephemeral key, and the AdditionalHeader that sends it to the client. */
type SignedKey = { keyPair: EphemeralKeyPair; additionalHeader: ExtensionObject }

/**
 * Creates the ephemeral key that a client encrypts its next password with (OPC UA Part 6 §6.8.2).
 *
 * @returns `undefined` if the SecurityPolicy of the channel does not use such keys.
 */
async function createSignedKey({
  policy,
  certificates,
}: ChannelSecurity): Promise<SignedKey | undefined> {
  if (!policy.enhancements || !certificates) return undefined
  const keyPair = await policy.enhancements.keyExchange.generateKeyPair()
  const additionalHeader = await createEphemeralKeyResponse(policy, certificates.local, keyPair.publicKey)
  return { keyPair, additionalHeader }
}

/** Compares a received certificate, which may be followed by its issuers, with a leaf certificate. */
function isSameCertificate(received: Uint8Array | null | undefined, expected: Uint8Array): boolean {
  try {
    return areBytesEqual(splitCertificateChain(received ?? new Uint8Array(0))[0], expected)
  } catch {
    return false
  }
}
