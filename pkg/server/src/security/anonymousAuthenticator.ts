import { AnonymousIdentityToken, ExpandedNodeId, ExtensionObjectEncoding, StatusCode } from 'opcjs-base'
import type { ExtensionObject, NodeId } from 'opcjs-base'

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
 * conform to the UserTokenPolicy that it names (§7.40.3 and §7.41), which includes that it can be
 * decoded.
 *
 * Throws an {@link AuthenticationError} with `StatusCode.BadIdentityTokenInvalid` if it does not. The message
 * names the type of the token, but never its content, which may hold a secret.
 */
export function validateAnonymousToken(token: ExtensionObject | null | undefined): void {
  if (token == null || isNullOrEmptyToken(token)) {
    return
  }
  if (!(token.data instanceof AnonymousIdentityToken)) {
    const problem = token.data === undefined ? 'could not be decoded' : 'is not supported'
    throw new AuthenticationError(`The identity token ${problem} (${describeFormat(token)})`)
  }
  if (token.data.policyId !== ANONYMOUS_POLICY_ID) {
    throw new AuthenticationError('The identity token names an unknown UserTokenPolicy')
  }
}

/** Ids of a token without a body that belong to an anonymous user. */
const ANONYMOUS_TYPE_IDS: unknown[] = [
  // Null (OPC UA Part 6 §5.2.2.15)
  0,
  new AnonymousIdentityToken().getTypeId(),
  new AnonymousIdentityToken().getBinaryEncodingId(),
]

/**
 * Whether the token has no body. A token of another type is not anonymous even then: the client
 * wants to log in as a certain user, and must not believe that this was successful.
 */
function isNullOrEmptyToken(token: ExtensionObject): boolean {
  const { namespace, identifier } = getTypeNodeId(token)
  return (
    token.encoding === ExtensionObjectEncoding.None &&
    namespace === 0 &&
    ANONYMOUS_TYPE_IDS.includes(identifier)
  )
}

/** Leaves out identifiers that are not numbers, as they may contain any text from the client. */
function describeFormat(token: ExtensionObject): string {
  const typeId = getTypeNodeId(token)
  const type = typeof typeId.identifier === 'number' ? typeId.toString() : 'not numeric'
  return `type ${type}, encoding ${ExtensionObjectEncoding[token.encoding]}`
}

function getTypeNodeId({ typeId }: ExtensionObject): NodeId {
  return typeId instanceof ExpandedNodeId ? typeId.nodeId : typeId
}
