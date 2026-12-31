import {
  AccessRestrictionFlags,
  ExtensionObject,
  IdentityCriteriaTypeEnum,
  IdentityMappingRuleType,
  NodeId,
  PermissionFlags,
  QualifiedName,
  type RolePermission,
  StatusCode,
  Variant,
  WellKnownRoles,
} from 'opcjs-base'

import { MethodError } from '../methods/methodError.js'
import type { AddressSpace } from './addressSpace.js'
import {
  DataTypeIds, MethodIds, ObjectIds, ObjectTypeIds, ReferenceTypeIds, VariableTypeIds,
} from './wellKnownIds.js'

const ROLE_SET = ns0(ObjectIds.ServerCapabilities_RoleSet)

/** The configuration of the Roles is only for administrators on encrypted channels (OPC UA Part 18 §4.4.1). */
const ADMIN_RESTRICTIONS =
  AccessRestrictionFlags.EncryptionRequired | AccessRestrictionFlags.ApplyRestrictionsToBrowse

type RolePropertyIds = { readonly identities: NodeId; readonly customConfiguration: NodeId }

type RoleDescription = {
  readonly roleId: NodeId
  readonly name: string
  readonly propertyIds: RolePropertyIds
  /** Who has the Role, if the server itself assigns it instead of the application. */
  readonly criteria?: readonly IdentityCriteriaTypeEnum[]
}

const { Anonymous, AuthenticatedUser, TrustedApplication } = IdentityCriteriaTypeEnum

const WELL_KNOWN_ROLES: readonly RoleDescription[] = [
  describe('Anonymous', 16192, 24140, [Anonymous, AuthenticatedUser]),
  describe('AuthenticatedUser', 16203, 24141, [AuthenticatedUser]),
  describe('TrustedApplication', 18626, 18631, [TrustedApplication]),
  describe('Observer', 16214, 24142),
  describe('Operator', 16225, 24143),
  describe('Engineer', 16236, 24144),
  describe('Supervisor', 16247, 24145),
  describe('ConfigureAdmin', 16269, 24146),
  describe('SecurityAdmin', 16258, 24147),
]

function describe(
  name: keyof typeof WellKnownRoles,
  identitiesId: number,
  customConfigurationId: number,
  criteria?: readonly IdentityCriteriaTypeEnum[],
): RoleDescription {
  const propertyIds = { identities: ns0(identitiesId), customConfiguration: ns0(customConfigurationId) }
  return { roleId: WellKnownRoles[name], name, propertyIds, criteria }
}

/** Permissions that only the SecurityAdmin has. */
export function forSecurityAdmin(permissions: number): RolePermission[] {
  return [{ roleId: WellKnownRoles.SecurityAdmin, permissions }]
}

/** Adds `Server/ServerCapabilities/RoleSet` with the well-known Roles (OPC UA Part 18 §4.3). */
export function addRoleSet(addressSpace: AddressSpace): void {
  addressSpace.addObject(ROLE_SET, 'RoleSet')
  addressSpace.addReference(ROLE_SET, ns0(ReferenceTypeIds.HasTypeDefinition), ns0(ObjectTypeIds.RoleSetType))
  addressSpace.addReference(ns0(ObjectIds.Server_ServerCapabilities), ns0(ReferenceTypeIds.HasComponent), ROLE_SET)
  WELL_KNOWN_ROLES.forEach(role => addRoleObject(addressSpace, role))
  addMethods(addressSpace)
}

/** Adds a Role to the RoleSet. */
export function addRoleObject(
  addressSpace: AddressSpace,
  { roleId, name, propertyIds, criteria }: RoleDescription,
): void {
  addressSpace.addObject(roleId, name)
  addressSpace.addReference(roleId, ns0(ReferenceTypeIds.HasTypeDefinition), ns0(ObjectTypeIds.RoleType))
  addressSpace.addReference(ROLE_SET, ns0(ReferenceTypeIds.HasComponent), roleId)

  const addProperty = (nodeId: NodeId, propertyName: string, dataType: number, value: Variant, valueRank: number) => {
    // The name is defined by the specification, whatever the namespace of the Role is.
    addressSpace.addVariable(nodeId, propertyName, ns0(dataType), value, valueRank).rename(new QualifiedName(0, propertyName))
    addressSpace.addReference(roleId, ns0(ReferenceTypeIds.HasProperty), nodeId)
    addressSpace.addReference(nodeId, ns0(ReferenceTypeIds.HasTypeDefinition), ns0(VariableTypeIds.PropertyType))
    addressSpace.setRolePermissions(nodeId, forSecurityAdmin(PermissionFlags.Browse | PermissionFlags.Read))
    addressSpace.setAccessRestrictions(nodeId, ADMIN_RESTRICTIONS)
  }
  const rules = (criteria ?? []).map(criteriaType =>
    ExtensionObject.newBinary(Object.assign(new IdentityMappingRuleType(), { criteriaType, criteria: '' })))
  const ruleArrayType = Variant.newFrom([ExtensionObject.newEmpty()]).type
  addProperty(
    propertyIds.identities, 'Identities', DataTypeIds.IdentityMappingRuleType, new Variant(ruleArrayType, rules), 1,
  )
  // Tells that the application assigns the Role, although there are no Identities.
  addProperty(
    propertyIds.customConfiguration, 'CustomConfiguration', DataTypeIds.Boolean,
    Variant.newFrom(criteria === undefined), -1,
  )
}

/** Adds the mandatory Methods. The Roles are part of the application, so clients cannot change them. */
function addMethods(addressSpace: AddressSpace): void {
  const add = (
    name: string,
    id: number,
    inputArguments: { name: string; dataType: NodeId }[],
    outputArguments: { name: string; dataType: NodeId }[],
    argumentIds: { inputArguments: NodeId; outputArguments?: NodeId },
  ) => {
    const methodId = ns0(id)
    addressSpace.addMethod(methodId, name)
    addressSpace.addReference(ROLE_SET, ns0(ReferenceTypeIds.HasComponent), methodId)
    addressSpace.implementMethod(methodId, {
      inputArguments,
      outputArguments,
      execute: () => {
        throw new MethodError('Clients cannot change the Roles', StatusCode.BadNotSupported)
      },
    }, argumentIds)
    addressSpace.setRolePermissions(methodId, forSecurityAdmin(PermissionFlags.Browse | PermissionFlags.Call))
    addressSpace.setAccessRestrictions(methodId, ADMIN_RESTRICTIONS)
  }
  const roleNodeId = { name: 'RoleNodeId', dataType: ns0(DataTypeIds.NodeId) }
  add(
    'AddRole',
    MethodIds.RoleSet_AddRole,
    [
      { name: 'RoleName', dataType: ns0(DataTypeIds.String) },
      { name: 'NamespaceUri', dataType: ns0(DataTypeIds.String) },
    ],
    [roleNodeId],
    {
      inputArguments: ns0(MethodIds.RoleSet_AddRole_InputArguments),
      outputArguments: ns0(MethodIds.RoleSet_AddRole_OutputArguments),
    },
  )
  add('RemoveRole', MethodIds.RoleSet_RemoveRole, [roleNodeId], [], {
    inputArguments: ns0(MethodIds.RoleSet_RemoveRole_InputArguments),
  })
}

function ns0(id: number): NodeId {
  return NodeId.newNumeric(0, id)
}
