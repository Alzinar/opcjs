import { type ChannelSecurity, MessageSecurityModeEnum, type NodeId, WellKnownRoles } from 'opcjs-base'

/** Who gets Roles. */
export type RoleCandidate = {
  /** Name of the user; undefined for an anonymous one. */
  readonly userName?: string
  /**
   * URI of the client application. Undefined on a channel without security, because it would not be
   * proven there.
   */
  readonly applicationUri?: string
}

/**
 * Returns the Roles that a client gets in addition to those that the server assigns itself: Anonymous,
 * AuthenticatedUser and TrustedApplication. It is called whenever a client activates a Session.
 */
export type RoleAssigner = (candidate: RoleCandidate) => readonly NodeId[] | Promise<readonly NodeId[]>

/**
 * Determines the Roles of a Session (OPC UA Part 18 §4.3 and §4.4).
 *
 * @param clientApplicationUri - URI of the client as it was stated
 */
export async function determineRoles(
  userName: string | undefined,
  clientApplicationUri: string,
  { mode }: ChannelSecurity,
  assignRoles?: RoleAssigner,
): Promise<NodeId[]> {
  // The server only accepts secured channels of clients whose certificate it trusts.
  const isTrusted = mode === MessageSecurityModeEnum.Sign || mode === MessageSecurityModeEnum.SignAndEncrypt
  const roles = [
    WellKnownRoles.Anonymous,
    ...(userName !== undefined ? [WellKnownRoles.AuthenticatedUser] : []),
    ...(isTrusted ? [WellKnownRoles.TrustedApplication] : []),
    ...((await assignRoles?.({ userName, applicationUri: isTrusted ? clientApplicationUri : undefined })) ?? []),
  ]
  return [...new Map(roles.map(role => [role.toString(), role])).values()]
}

/** Whether two Sessions, or states of one, have the same Roles. */
export function hasSameRoles(a: readonly NodeId[], b: readonly NodeId[]): boolean {
  const keys = new Set(a.map(role => role.toString()))
  return a.length === b.length && b.every(role => keys.has(role.toString()))
}
