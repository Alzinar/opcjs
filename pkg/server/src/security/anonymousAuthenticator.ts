import { AnonymousIdentityToken, StatusCode } from 'opcjs-base'
import type { ExtensionObject } from 'opcjs-base'

/**
 * Error thrown when the supplied identity token is not acceptable.
 *
 * Carries the OPC UA status code that should be returned to the client.
 */
export class AuthenticationError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = StatusCode.BadIdentityTokenInvalid,
  ) {
    super(message)
    this.name = 'AuthenticationError'
  }
}

/** `policyId` of the only UserTokenPolicy the server offers. */
export const ANONYMOUS_POLICY_ID = 'anonymous'

/**
 * Validates that the supplied `userIdentityToken` identifies an anonymous user, the only kind of
 * user the server supports.
 *
 * A null or empty token always means anonymous (OPC UA Part 4 §5.7.3.2). Any other token has to
 * conform to the UserTokenPolicy that it names (§7.40.3 and §7.41).
 *
 * Throws an {@link AuthenticationError} with `StatusCode.BadIdentityTokenInvalid` if it does not.
 */
export function validateAnonymousToken(token: ExtensionObject | null | undefined): void {
  if (token?.data == null) {
    return
  }
  if (!(token.data instanceof AnonymousIdentityToken)) {
    throw new AuthenticationError(
      `Expected AnonymousIdentityToken, got ${token.data.constructor.name}`,
    )
  }
  if (token.data.policyId !== ANONYMOUS_POLICY_ID) {
    throw new AuthenticationError('The identity token names an unknown UserTokenPolicy')
  }
}
