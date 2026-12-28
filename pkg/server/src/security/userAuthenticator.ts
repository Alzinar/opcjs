import {
  ChannelSecurity,
  StatusCode,
  UserNameIdentityToken,
  UserTokenTypeEnum,
} from 'opcjs-base'
import type { ApplicationIdentity, ExtensionObject } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import type { Session } from '../sessions/session.js'
import { AuthenticationError, validateAnonymousToken } from './anonymousAuthenticator.js'
import { LoginLimiter } from './loginLimiter.js'
import { readUserCredentials } from './userNameAuthentication.js'
import { loadPasswordIdentity, makeUserTokenPolicies } from './userTokenPolicies.js'

/**
 * Time after which a failed login is answered, in milliseconds. It hides which check failed, and how
 * long the application needed to look for the user (OPC UA Part 4 §7.40.2.1).
 */
const FAILURE_RESPONSE_TIME_MS = 500

/** Where a login comes from. */
export type LoginChannel = {
  readonly security: ChannelSecurity
  /** Network address of the client, if it is known. */
  readonly clientAddress?: string
}

/** A user that logged in. */
export type AuthenticatedUser = {
  /** Name of the user; undefined for an anonymous one. */
  readonly userName?: string
}

/** Whether a client wants to log in with a user name. */
export function isUserNameToken(token: ExtensionObject | null | undefined): boolean {
  return token?.data instanceof UserNameIdentityToken
}

/** Validates the user identity tokens of ActivateSession requests (OPC UA Part 4 §5.7.3 and §7.40). */
export class SessionUserAuthenticator {
  private readonly limiter: LoginLimiter

  /**
   * Finds out who the user of a session is.
   *
   * @throws {AuthenticationError} If the token is not acceptable, or the user is refused.
   */
  async authenticate(
    token: ExtensionObject | null | undefined,
    session: Session,
    channel: LoginChannel,
  ): Promise<AuthenticatedUser> {
    if (!this.config.authenticateUser || !(token?.data instanceof UserNameIdentityToken)) {
      validateAnonymousToken(token)
      if (!this.config.allowAnonymous) {
        throw new AuthenticationError(
          'Anonymous users are not allowed',
          StatusCode.BadIdentityTokenRejected,
        )
      }
      return {}
    }

    const { data } = token
    const responseTime = Date.now() + FAILURE_RESPONSE_TIME_MS
    try {
      return await this.limiter.run(
        getClientKey(channel),
        () => this.checkUserName(data, session, channel),
        (error) => error instanceof AuthenticationError,
        () => new AuthenticationError('The client is locked out', StatusCode.BadUserAccessDenied),
      )
    } catch (error) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, responseTime - Date.now())))
      throw error
    }
  }

  private async checkUserName(
    token: UserNameIdentityToken,
    session: Session,
    { security }: LoginChannel,
  ): Promise<AuthenticatedUser> {
    const { certificates } = security
    const server: ApplicationIdentity | undefined =
      certificates?.local ?? (await loadPasswordIdentity(this.config, this.config.certificateStore))
    const tokenPolicy = makeUserTokenPolicies(
      this.config,
      { policyUri: security.policy.uri, mode: security.mode },
      server !== undefined,
    ).find(({ tokenType, policyId }) =>
      tokenType === UserTokenTypeEnum.UserName && policyId === token.policyId)
    if (!tokenPolicy) {
      throw new AuthenticationError('The identity token names an unknown UserTokenPolicy')
    }
    const credentials = await readUserCredentials(token, tokenPolicy, {
      serverNonce: session.serverNonce,
      server,
      clientCertificate: certificates?.remoteCertificate,
      ephemeralKey: session.ephemeralKey,
    })

    if ((await this.config.authenticateUser?.(credentials)) !== true) {
      throw new AuthenticationError('User name or password is wrong', StatusCode.BadUserAccessDenied)
    }
    return { userName: credentials.userName }
  }

  constructor(private readonly config: ConfigurationServer) {
    this.limiter = new LoginLimiter(config)
  }
}

/**
 * Identifies a client for the {@link LoginLimiter}. The certificate of a secured channel is proven,
 * so unlike with an address or ApplicationUri, nobody can get others locked out with it.
 */
function getClientKey({ security, clientAddress }: LoginChannel): string {
  const certificate = security.certificates?.remoteCertificate
  return certificate
    ? `certificate ${Buffer.from(certificate).toString('base64')}`
    : `address ${clientAddress ?? 'unknown'}`
}
