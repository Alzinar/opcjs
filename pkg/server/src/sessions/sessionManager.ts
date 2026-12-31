import {
  areBytesEqual,
  ChannelSecurity,
  createSessionNonce,
  getLogger,
  MessageSecurityModeEnum,
  NodeId,
  StatusCode,
  verifyClientSignature,
} from 'opcjs-base'
import type { ExtensionObject, ILogger, SessionNonces, SignatureData } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { AuthenticationError } from '../security/anonymousAuthenticator.js'
import { determineRoles, hasSameRoles } from '../security/roleAssignment.js'
import { SessionUserAuthenticator } from '../security/userAuthenticator.js'
import type { AuthenticatedUser } from '../security/userAuthenticator.js'
import type { Session } from './session.js'

/**
 * Error thrown by {@link SessionManager} for invalid or expired sessions.
 *
 * Carries the OPC UA status code to return to the client.
 */
export class SessionError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message)
    this.name = 'SessionError'
  }
}

/** Shortest length that OPC UA Part 4 §7.35 allows for random authentication tokens, in bytes. */
const AUTHENTICATION_TOKEN_LENGTH = 32

/**
 * Monotonically increasing counter for `sessionId` values. These are public, so nothing secret may
 * be derived from them.
 */
let nextSessionNumericId = 1

/**
 * Creates a random `authenticationToken`. Whoever knows it can act as the client on a channel
 * without security, so it must not be guessable (OPC UA Part 4 §7.35).
 */
function createAuthenticationToken(): NodeId {
  return new NodeId(0, crypto.getRandomValues(new Uint8Array(AUTHENTICATION_TOKEN_LENGTH)))
}

/**
 * Manages the lifecycle of OPC UA sessions on the server.
 *
 * Responsibilities:
 * - Allocate a unique `sessionId` and a secret, random `authenticationToken`
 * - Generate 32-byte server nonces
 * - Validate identity tokens on activation
 * - Enforce `maxSessions` limit
 * - Clean up expired sessions via a timer
 *
 * The `authenticationToken` is a secret (OPC UA Part 4 §7.35), so log and error messages identify
 * sessions by their `sessionId` only.
 *
 * @see OPC UA Part 4 §5.6 Session Services
 */
export class SessionManager {
  private readonly sessions = new Map<string, Session>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly logger: ILogger
  private readonly userAuthenticator: SessionUserAuthenticator
  /** Called when a session ends because its client has not sent anything for too long. */
  onSessionExpired?: (authToken: NodeId) => void
  /** Called whenever a session ends, except when the server stops. */
  onSessionEnded?: (session: Session, isTimeout: boolean) => void

  constructor(private readonly config: ConfigurationServer) {
    this.userAuthenticator = new SessionUserAuthenticator(config)
    this.logger = getLogger('sessions.SessionManager')
  }

  /**
   * Creates a new (not yet activated) session.
   *
   * Generates a unique `sessionId` and `authenticationToken`.  Clamps `requestedTimeoutMs` to the configured
   * `[minSessionTimeoutMs, maxSessionTimeoutMs]` range.
   *
   * Throws {@link SessionError} with `StatusCode.BadTooManySessions` when the
   * server session limit has been reached.
   *
   * @param channelId - channelId of the secure channel from which the request arrived
   * @param requestedTimeoutMs - client-requested session timeout in milliseconds
   * @param security - security of that channel
   * @param nonces - nonces of the CreateSession request and response
   * @param clientApplicationUri - URI of the client application
   */
  createSession(
    channelId: number,
    requestedTimeoutMs: number,
    security = ChannelSecurity.none,
    nonces: SessionNonces = { clientNonce: new Uint8Array(0), serverNonce: createSessionNonce() },
    clientApplicationUri = '',
  ): Session {
    if (this.sessions.size >= this.config.maxSessions) {
      throw new SessionError(
        `Session limit of ${this.config.maxSessions} reached`,
        StatusCode.BadTooManySessions,
      )
    }

    const revisedTimeoutMs = Math.max(
      this.config.minSessionTimeoutMs,
      Math.min(requestedTimeoutMs, this.config.maxSessionTimeoutMs),
    )

    // Also the NodeId of the diagnostics of the session (OPC UA Part 4 §5.7.2.2), so it must not be the
    // one of a standard node or of the application.
    const sessionId = NodeId.newString(1, `ServerDiagnostics.Session.${nextSessionNumericId++}`)
    const authenticationToken = createAuthenticationToken()

    const now = new Date()
    const session: Session = {
      sessionId,
      authenticationToken,
      ...nonces,
      roles: [],
      clientApplicationUri,
      security,
      revisedTimeoutMs,
      boundChannelId: channelId,
      isActivated: false,
      createdAt: now,
      lastActivityAt: now,
      continuationPoints: new Map(),
      registeredNodes: new Set(),
    }

    const key = authenticationToken.toString()
    this.sessions.set(key, session)
    this.scheduleTimeout(session)

    this.logger.debug(
      `Session created: ${sessionId.toString()} (timeout=${revisedTimeoutMs}ms)`,
    )

    return session
  }

  /**
   * Verifies that the client owns the certificate the session was created with
   * (OPC UA Part 4 §5.7.3.1). Always succeeds for SecurityPolicy None.
   *
   * Throws {@link SessionError} with `BadApplicationSignatureInvalid` if it does not.
   */
  async verifyClientSignature(
    authToken: NodeId,
    signature: SignatureData | null | undefined,
    security: ChannelSecurity,
  ): Promise<void> {
    const session = this.findSession(authToken)
    const ownCertificate = security.certificates?.local.certificate ?? new Uint8Array(0)
    if (!(await verifyClientSignature(security, signature, ownCertificate, session))) {
      throw new SessionError(
        'The client signature is missing or invalid',
        StatusCode.BadApplicationSignatureInvalid,
      )
    }
  }

  /**
   * Activates a previously created session.
   *
   * Validates the `authenticationToken`, checks the secure-channel binding,
   * and validates the `userIdentityToken`. If that fails, the session stays as it was.
   * Otherwise, it gets a new `serverNonce`.
   *
   * Throws {@link SessionError} for invalid/expired session tokens.
   * Throws {@link AuthenticationError} for identity tokens that are not acceptable.
   *
   * @param authToken - authenticationToken from the `ActivateSessionRequest` header
   * @param userIdentityToken - identity token extension object from the request
   * @param channelId - channelId of the secure channel sending the request
   * @param security - security of that channel
   * @param clientAddress - network address of the client, if it is known
   */
  async activateSession(
    authToken: NodeId,
    userIdentityToken: ExtensionObject | null | undefined,
    channelId: number,
    security = ChannelSecurity.none,
    clientAddress?: string,
  ): Promise<Session> {
    const session = this.findSession(authToken)
    if (session.boundChannelId !== channelId) {
      verifyChannelChange(session, security)
    }

    const { serverNonce } = session
    const user = await this.userAuthenticator.authenticate(userIdentityToken, session, {
      security,
      clientAddress,
    })
    const roles = await determineRoles(
      user.userName, session.clientApplicationUri, security, this.config.assignRoles,
    )

    // Other requests may have been processed in the meantime, which may have ended the session.
    this.findSession(authToken)
    if (session.serverNonce !== serverNonce) {
      throw new SessionError(
        'Another activation has used the server nonce in the meantime',
        StatusCode.BadNonceInvalid,
      )
    }
    if (session.boundChannelId !== channelId) {
      verifyUserOnNewChannel(session, user, security)
    }

    // A nonce can only be used once (OPC UA Part 4 §5.7.3.1).
    session.serverNonce = createSessionNonce()
    session.userName = user.userName
    if (!hasSameRoles(session.roles, roles)) {
      // They contain nodes that the new user may not be allowed to see.
      session.continuationPoints.clear()
    }
    session.roles = roles
    session.boundChannelId = channelId
    session.isActivated = true
    session.lastActivityAt = new Date()

    this.rescheduleTimeout(session)

    this.logger.debug(`Session activated: ${session.sessionId.toString()}`)

    return session
  }

  /**
   * Closes a session and cancels its timeout timer.
   *
   * Silently ignores unknown tokens so that close-on-disconnect paths are safe.
   *
   * @param authToken - authenticationToken from the `CloseSessionRequest` header
   */
  closeSession(authToken: NodeId): void {
    const key = authToken.toString()
    const session = this.sessions.get(key)
    if (session == null) {
      return
    }
    this.cancelTimeout(key)
    this.sessions.delete(key)
    this.logger.debug(`Session closed: ${session.sessionId.toString()}`)
    this.onSessionEnded?.(session, false)
  }

  /**
   * Validates that the session for `authToken` exists and has been activated.
   *
   * Throws {@link SessionError} with the appropriate OPC UA status code when
   * validation fails.  Should be called by the service dispatcher before
   * processing any session-bearing request.
   *
   * @param authToken - authenticationToken from the request header
   * @param channelId - channelId of the secure channel sending the request. When given, it must
   *   be the one the session is bound to (OPC UA Part 4 §5.7.3.1).
   */
  validateSession(authToken: NodeId, channelId?: number): Session {
    const session =
      channelId === undefined
        ? this.findSession(authToken)
        : this.validateSessionOwner(authToken, channelId)
    if (!session.isActivated) {
      throw new SessionError(
        `Session ${session.sessionId.toString()} has not been activated`,
        StatusCode.BadSessionClosed,
      )
    }
    return session
  }

  /**
   * Validates that the session for `authToken` exists and belongs to the secure channel, whether
   * it has been activated or not. That is all CloseSession requires (OPC UA Part 4 §5.7.4.1).
   *
   * Throws {@link SessionError} if it does not.
   */
  validateSessionOwner(authToken: NodeId, channelId: number): Session {
    const session = this.findSession(authToken)
    if (session.boundChannelId !== channelId) {
      throw new SessionError(
        `Session ${session.sessionId.toString()} belongs to another secure channel`,
        StatusCode.BadSecureChannelIdInvalid,
      )
    }
    return session
  }

  /**
   * Updates `lastActivityAt` and resets the idle timeout for the session.
   *
   * MUST be called by the service dispatcher after each successful service
   * invocation to prevent idle sessions from being reaped.
   *
   * @param authToken - authenticationToken from the processed request
   */
  touchSession(authToken: NodeId): void {
    const session = this.sessions.get(authToken.toString())
    if (session == null) {
      return
    }
    session.lastActivityAt = new Date()
    this.rescheduleTimeout(session)
  }

  /** Number of sessions currently held (activated or not). */
  get sessionCount(): number {
    return this.sessions.size
  }

  /** All sessions currently held (activated or not). */
  getSessions(): Session[] {
    return [...this.sessions.values()]
  }

  /** The session of a token, whatever its state is; undefined if there is none. */
  getSession(authToken: NodeId): Session | undefined {
    return this.sessions.get(authToken.toString())
  }

  /** Authentication tokens of every session currently held. */
  getAuthenticationTokens(): NodeId[] {
    return [...this.sessions.values()].map(session => session.authenticationToken)
  }

  /**
   * Closes all active sessions and cancels their timeout timers.
   *
   * Called during server shutdown so that no timers linger after the process
   * would otherwise be idle.
   */
  closeAllSessions(): void {
    for (const key of [...this.sessions.keys()]) {
      this.cancelTimeout(key)
    }
    this.sessions.clear()
    this.logger.debug('All sessions closed')
  }

  // ── internal helpers ──────────────────────────────────────────────────────

  private findSession(authToken: NodeId): Session {
    const session = this.sessions.get(authToken.toString())
    if (session == null) {
      throw new SessionError(
        'No session exists for the given authenticationToken',
        StatusCode.BadSessionIdInvalid,
      )
    }
    return session
  }

  private scheduleTimeout(session: Session): void {
    const key = session.authenticationToken.toString()
    const timer = setTimeout(() => {
      this.sessions.delete(key)
      this.timers.delete(key)
      this.logger.debug(`Session timed out and removed: ${session.sessionId.toString()}`)
      this.onSessionExpired?.(session.authenticationToken)
      this.onSessionEnded?.(session, true)
    }, session.revisedTimeoutMs)
    this.timers.set(key, timer)
  }

  private rescheduleTimeout(session: Session): void {
    this.cancelTimeout(session.authenticationToken.toString())
    this.scheduleTimeout(session)
  }

  private cancelTimeout(key: string): void {
    const timer = this.timers.get(key)
    if (timer != null) {
      clearTimeout(timer)
      this.timers.delete(key)
    }
  }
}

/**
 * Checks whether a session may move to another secure channel (OPC UA Part 4 §5.7.3.1).
 *
 * Throws {@link SessionError} if it may not.
 */
function verifyChannelChange(session: Session, security: ChannelSecurity): void {
  if (!session.isActivated) {
    throw new SessionError(
      'The first activation must use the secure channel that created the session',
      StatusCode.BadSecureChannelIdInvalid,
    )
  }
  const original = session.security
  if (security.policy.uri !== original.policy.uri || security.mode !== original.mode) {
    throw new SessionError(
      'The secure channel must have the security policy and mode of the original one',
      StatusCode.BadSecurityPolicyRejected,
    )
  }
  if (original.certificates && !hasSameClient(original, security)) {
    throw new SessionError(
      'The secure channel must use the client certificate of the original one',
      StatusCode.BadSecurityChecksFailed,
    )
  }
}

/**
 * Checks whether the user may move a session to another secure channel (OPC UA Part 4 §5.7.3.1).
 *
 * Throws {@link SessionError} if not.
 */
function verifyUserOnNewChannel(
  session: Session,
  { userName }: AuthenticatedUser,
  security: ChannelSecurity,
): void {
  if (userName !== session.userName) {
    throw new SessionError(
      'The user of a session cannot change together with the secure channel',
      StatusCode.BadIdentityChangeNotSupported,
    )
  }
  // Nothing proves who an anonymous user is. Without encryption, the session could be taken over by
  // anyone who read the authenticationToken from the network.
  if (userName === undefined && security.mode === MessageSecurityModeEnum.Sign) {
    throw new SessionError(
      'Anonymous sessions cannot change a secure channel that only signs',
      StatusCode.BadIdentityTokenRejected,
    )
  }
}

function hasSameClient(a: ChannelSecurity, b: ChannelSecurity): boolean {
  const empty = new Uint8Array(0)
  return areBytesEqual(
    a.certificates?.remoteCertificate ?? empty,
    b.certificates?.remoteCertificate ?? empty,
  )
}

export { AuthenticationError }
