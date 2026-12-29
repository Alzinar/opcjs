import { NodeId } from './nodeId.js'

/** Bits of the AccessLevel and UserAccessLevel Attributes (OPC UA Part 3 §8.57). */
export const AccessLevelFlags = {
  CurrentRead: 0x01,
  CurrentWrite: 0x02,
  HistoryRead: 0x04,
  HistoryWrite: 0x08,
  SemanticChange: 0x10,
  StatusWrite: 0x20,
  TimestampWrite: 0x40,
} as const

/** What a Role may do with a Node: bits of a PermissionType (OPC UA Part 3 §8.55). */
export const PermissionFlags = {
  /** See the Node, its References, and its Attributes other than Value and RolePermissions. */
  Browse: 0x1,
  /** Read the RolePermissions Attribute. */
  ReadRolePermissions: 0x2,
  /** Write Attributes other than Value, Historizing and RolePermissions. */
  WriteAttribute: 0x4,
  /** Write the RolePermissions Attribute. */
  WriteRolePermissions: 0x8,
  /** Write the Historizing Attribute. */
  WriteHistorizing: 0x10,
  /** Read the Value Attribute. */
  Read: 0x20,
  /** Write the Value Attribute. */
  Write: 0x40,
  ReadHistory: 0x80,
  InsertHistory: 0x100,
  ModifyHistory: 0x200,
  DeleteHistory: 0x400,
  /** Receive Events; needed for both the type and the source of an Event. */
  ReceiveEvents: 0x800,
  /** Call a Method; needed for both the Method and the Object. */
  Call: 0x1000,
  AddReference: 0x2000,
  RemoveReference: 0x4000,
  DeleteNode: 0x8000,
  /** Add Nodes to a namespace; only meaningful in the defaults of a namespace. */
  AddNode: 0x1_0000,
} as const

/** What a channel needs for the access to a Node: bits of an AccessRestrictionType (OPC UA Part 3 §8.56). */
export const AccessRestrictionFlags = {
  /** The channel signs all messages. */
  SigningRequired: 0x1,
  /** The channel encrypts all messages. */
  EncryptionRequired: 0x2,
  /** The Node cannot be accessed without a Session. */
  SessionRequired: 0x4,
  /** Without the required security, the Node is also hidden. */
  ApplyRestrictionsToBrowse: 0x8,
} as const

/** The Roles that the specification defines (OPC UA Part 3 §4.9.2). */
export const WellKnownRoles = {
  /** Every Session has this Role, also those of users who logged in. */
  Anonymous: NodeId.newNumeric(0, 15644),
  /** Everyone who logged in. */
  AuthenticatedUser: NodeId.newNumeric(0, 15656),
  /** Client applications with a trusted certificate on a channel that at least signs. */
  TrustedApplication: NodeId.newNumeric(0, 18625),
  Observer: NodeId.newNumeric(0, 15668),
  Operator: NodeId.newNumeric(0, 15680),
  Engineer: NodeId.newNumeric(0, 16036),
  Supervisor: NodeId.newNumeric(0, 15692),
  ConfigureAdmin: NodeId.newNumeric(0, 15716),
  SecurityAdmin: NodeId.newNumeric(0, 15704),
} as const

/** Permissions of one Role for a Node or a namespace (OPC UA Part 3 §5.2.9). */
export type RolePermission = {
  /** NodeId of the Role, e.g. one of {@link WellKnownRoles}. */
  readonly roleId: NodeId
  /** {@link PermissionFlags} */
  readonly permissions: number
}
