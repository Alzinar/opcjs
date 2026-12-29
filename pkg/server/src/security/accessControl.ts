import {
  AccessLevelFlags,
  AccessRestrictionFlags,
  type ChannelSecurity,
  DataValue,
  MessageSecurityModeEnum,
  type NodeId,
  PermissionFlags,
  type RolePermission,
  StatusCode,
  uaByte,
  Variant,
} from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { AttributeId, makeRolePermissionsVariant, VariableNode } from '../addressSpace/node.js'
import type { Session } from '../sessions/session.js'

/** What decides about the access of a Session: its Roles and the security of its channel. */
export type AccessSubject = Pick<Session, 'roles' | 'security'>

const HISTORY_WRITE_PERMISSIONS =
  PermissionFlags.InsertHistory | PermissionFlags.ModifyHistory | PermissionFlags.DeleteHistory

/** The bits of the UserAccessLevel that need any of the permissions (OPC UA Part 3 §8.55). */
const ACCESS_LEVEL_PERMISSIONS = [
  [AccessLevelFlags.CurrentRead, PermissionFlags.Read],
  [AccessLevelFlags.CurrentWrite | AccessLevelFlags.StatusWrite | AccessLevelFlags.TimestampWrite, PermissionFlags.Write],
  [AccessLevelFlags.HistoryRead, PermissionFlags.ReadHistory],
  [AccessLevelFlags.HistoryWrite, HISTORY_WRITE_PERMISSIONS],
] as const

/**
 * Checks whether a Session has a permission for a Node, which need not exist: the source of an Event
 * may be unknown to the address space, so that only the rules of its namespace apply.
 *
 * @param permission - One of the `PermissionFlags`, or several of which one is enough
 * @returns `Good`, `BadSecurityModeInsufficient` or `BadUserAccessDenied`
 * @see OPC UA Part 3 §4.9, §5.2.9 and §5.2.11
 */
export function checkAccess(
  addressSpace: IAddressSpace,
  { roles, security }: AccessSubject,
  nodeId: NodeId,
  permission: number,
): StatusCode {
  const node = addressSpace.getNode(nodeId)
  const namespace = addressSpace.getNamespaceAccess?.(nodeId.namespace)

  const restrictions = node?.accessRestrictions ?? namespace?.accessRestrictions ?? 0
  if (!isSecureEnough(security, restrictions, permission)) {
    return StatusCode.BadSecurityModeInsufficient
  }
  const rolePermissions = node?.rolePermissions ?? namespace?.rolePermissions
  if (rolePermissions === undefined) {
    return StatusCode.Good
  }
  const granted = getUserRolePermissions(rolePermissions, roles).reduce((all, { permissions }) => all | permissions, 0)
  return (granted & permission) === 0 ? StatusCode.BadUserAccessDenied : StatusCode.Good
}

/**
 * Returns the permissions of each Role that a Session has. Roles without permissions are included, because
 * clients take an empty list for missing information.
 */
export function getUserRolePermissions(
  rolePermissions: readonly RolePermission[],
  roles: readonly NodeId[],
): RolePermission[] {
  return roles.map(roleId => ({
    roleId,
    permissions: rolePermissions
      .filter(entry => entry.roleId.toString() === roleId.toString())
      .reduce((all, { permissions }) => all | permissions, 0),
  }))
}

/**
 * Reads an Attribute on behalf of a Session, so that the value depends on its permissions.
 *
 * @returns The value, or the reason why the Session cannot read it as StatusCode
 */
export function readAs(
  addressSpace: IAddressSpace,
  subject: AccessSubject,
  nodeId: NodeId,
  attributeId: number,
): DataValue {
  const value = addressSpace.read(nodeId, attributeId)
  if (value.statusCode === StatusCode.BadNodeIdUnknown || value.statusCode === StatusCode.BadAttributeIdInvalid) {
    return value
  }
  if (attributeId === AttributeId.Value && !hasCurrentRead(addressSpace, nodeId)) {
    return new DataValue(undefined, StatusCode.BadNotReadable)
  }
  const access = checkAccess(addressSpace, subject, nodeId, getReadPermission(attributeId))
  if (access !== StatusCode.Good) {
    return new DataValue(undefined, access)
  }

  const node = addressSpace.getNode(nodeId)
  switch (attributeId) {
    case AttributeId.Value:
      return (node instanceof VariableNode ? node.readValueFor(subject.roles) : undefined) ?? value
    case AttributeId.UserAccessLevel:
      return replaceValue(value, accessLevel =>
        Variant.newFrom(uaByte(limitAccessLevel(addressSpace, subject, nodeId, Number(accessLevel)))))
    case AttributeId.UserExecutable:
      return replaceValue(value, isExecutable =>
        Variant.newFrom(
          isExecutable === true && checkAccess(addressSpace, subject, nodeId, PermissionFlags.Call) === StatusCode.Good,
        ))
    case AttributeId.UserRolePermissions:
      return node?.rolePermissions === undefined
        ? value
        : replaceValue(value, () =>
          makeRolePermissionsVariant(getUserRolePermissions(node.rolePermissions ?? [], subject.roles)))
    default:
      return value
  }
}

/** Variables whose value can only be written tell so with their AccessLevel. VariableTypes have none. */
function hasCurrentRead(addressSpace: IAddressSpace, nodeId: NodeId): boolean {
  const accessLevel = addressSpace.getNode(nodeId)?.read(AttributeId.AccessLevel).value?.value
  return accessLevel === undefined || (Number(accessLevel) & AccessLevelFlags.CurrentRead) !== 0
}

function getReadPermission(attributeId: number): number {
  switch (attributeId) {
    case AttributeId.Value:
      return PermissionFlags.Read
    case AttributeId.RolePermissions:
      return PermissionFlags.ReadRolePermissions
    default:
      return PermissionFlags.Browse
  }
}

function limitAccessLevel(
  addressSpace: IAddressSpace,
  subject: AccessSubject,
  nodeId: NodeId,
  accessLevel: number,
): number {
  return ACCESS_LEVEL_PERMISSIONS.reduce(
    (level, [bits, permissions]) =>
      checkAccess(addressSpace, subject, nodeId, permissions) === StatusCode.Good ? level : level & ~bits,
    accessLevel,
  )
}

function isSecureEnough({ mode }: ChannelSecurity, restrictions: number, permission: number): boolean {
  const { ApplyRestrictionsToBrowse, EncryptionRequired, SigningRequired } = AccessRestrictionFlags
  if (permission === PermissionFlags.Browse && (restrictions & ApplyRestrictionsToBrowse) === 0) {
    return true
  }
  const isEncrypted = mode === MessageSecurityModeEnum.SignAndEncrypt
  const isSigned = isEncrypted || mode === MessageSecurityModeEnum.Sign
  return (
    ((restrictions & EncryptionRequired) === 0 || isEncrypted) && ((restrictions & SigningRequired) === 0 || isSigned)
  )
}

function replaceValue(dataValue: DataValue, replace: (value: unknown) => Variant): DataValue {
  return new DataValue(replace(dataValue.value?.value), dataValue.statusCode, dataValue.sourceTimestamp)
}
