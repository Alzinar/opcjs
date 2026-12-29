import type { RolePermission } from 'opcjs-base'

/** What the current user may do with a Node, as far as the server tells it. */
export type NodePermissions = {
  /**
   * `PermissionFlags` of the current user, i.e. of all Roles of the session together. Undefined if the
   * server does not publish them, which does not mean that everything is allowed.
   */
  readonly userPermissions?: number
  /** Permissions of all Roles. Undefined if the user may not read them: usually, only administrators may. */
  readonly rolePermissions?: readonly RolePermission[]
  /** `AccessRestrictionFlags`: the security that the channel needs. Undefined if the server does not publish them. */
  readonly accessRestrictions?: number
  /** `AccessLevelFlags` of a Variable for the current user. Undefined for other Nodes. */
  readonly userAccessLevel?: number
  /** Whether the current user may call a Method. Undefined for other Nodes. */
  readonly isUserExecutable?: boolean
}
