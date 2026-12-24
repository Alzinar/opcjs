/** Returns the name of a SecurityPolicy for messages: the fragment of its URI. */
export function getSecurityPolicyName(uri: string): string {
  return uri.slice(uri.indexOf('#') + 1)
}
