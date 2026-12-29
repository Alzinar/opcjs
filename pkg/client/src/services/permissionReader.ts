import {
  BrowseDescription,
  BrowseDirectionEnum,
  BrowseResultMaskEnum,
  type DataValue,
  ExtensionObject,
  NodeId,
  type ReferenceDescription,
  type RolePermission,
  RolePermissionType,
  ServiceError,
  StatusCode,
  StatusCodeToString,
  Variant,
} from 'opcjs-base'

import type { NodePermissions } from '../nodePermissions.js'
import type { AttributeService } from './attributeService.js'
import {
  AttrIdAccessRestrictions,
  AttrIdRolePermissions,
  AttrIdUserAccessLevel,
  AttrIdUserExecutable,
  AttrIdUserRolePermissions,
  AttrIdValue,
} from './attributeServiceAttributes.js'
import type { BrowseService } from './browseService.js'

const NAMESPACE_ARRAY = NodeId.newNumeric(0, 2255)
const NAMESPACES = NodeId.newNumeric(0, 11715)
const HAS_PROPERTY = NodeId.newNumeric(0, 46)
const HAS_COMPONENT = NodeId.newNumeric(0, 47)

const NODE_ATTRIBUTES = [
  AttrIdUserRolePermissions, AttrIdRolePermissions, AttrIdAccessRestrictions, AttrIdUserAccessLevel, AttrIdUserExecutable,
]
/** Properties of NamespaceMetadataType that apply to Nodes without the Attribute, in the same order. */
const NAMESPACE_DEFAULTS = ['DefaultUserRolePermissions', 'DefaultRolePermissions', 'DefaultAccessRestrictions']
const NAMESPACE_URI = 'NamespaceUri'

type Values = readonly [userRolePermissions: unknown, rolePermissions: unknown, accessRestrictions: unknown]

/** Finds out what the user may do with a Node (OPC UA Part 3 §5.2.9 to §5.2.11). */
export class PermissionReader {
  /** @throws {ServiceError} If the Node is unknown, or the user may not see it */
  async read(nodeId: NodeId): Promise<NodePermissions> {
    const values = await this.attributeService.readAttributes(
      NODE_ATTRIBUTES.map(attributeId => ({ nodeId, attributeId })),
    )
    const [userRolePermissions, rolePermissions, accessRestrictions, userAccessLevel, userExecutable] =
      NODE_ATTRIBUTES.map((attributeId, index) => getAttribute(values[index], attributeId, nodeId))

    // A Node without own permissions has those of its namespace. An empty array means the same.
    const own: Values = [nonEmpty(userRolePermissions), nonEmpty(rolePermissions), accessRestrictions]
    const defaults = own.includes(undefined) ? await this.readDefaults(nodeId.namespace) : undefined
    // Some servers publish an empty array for a namespace without any configuration.
    const user = toRolePermissions(own[0] ?? nonEmpty(defaults?.[0]))
    // If the Node has permissions that the user may not read, those of the namespace would be wrong.
    const isHidden = own[1] === undefined && own[0] !== undefined
    return {
      userPermissions: user?.reduce((all, { permissions }) => (all | permissions) >>> 0, 0),
      rolePermissions: toRolePermissions(own[1] ?? (isHidden ? undefined : nonEmpty(defaults?.[1]))),
      accessRestrictions: toNumber(own[2] ?? defaults?.[2]),
      userAccessLevel: toNumber(userAccessLevel),
      isUserExecutable: typeof userExecutable === 'boolean' ? userExecutable : undefined,
    }
  }

  private async readDefaults(namespaceIndex: number): Promise<Values | undefined> {
    // The client reads its NamespaceTable in the background, so it may not have or know the namespace yet.
    const [namespaceArray] = await this.attributeService.readAttributes([
      { nodeId: NAMESPACE_ARRAY, attributeId: AttrIdValue },
    ])
    const uris = getValue(namespaceArray)
    const namespaceUri: unknown = Array.isArray(uris) ? uris[namespaceIndex] : undefined
    if (typeof namespaceUri !== 'string') {
      return undefined
    }
    const namespaces = await this.browse(NAMESPACES, HAS_COMPONENT)
    // The BrowseName usually is the URI, which saves requests, but only the Property is reliable.
    const isLikely = ({ browseName }: ReferenceDescription): number => Number(browseName?.name === namespaceUri)
    for (const metadata of [...namespaces].sort((a, b) => isLikely(b) - isLikely(a))) {
      const properties = await this.browse(metadata.nodeId.nodeId, HAS_PROPERTY)
      const found = properties.filter(({ browseName }) => [NAMESPACE_URI, ...NAMESPACE_DEFAULTS].includes(browseName.name))
      if (found.length === 0) {
        continue
      }
      const results = await this.attributeService.readAttributes(
        found.map(({ nodeId }) => ({ nodeId: nodeId.nodeId, attributeId: AttrIdValue })),
      )
      const values = new Map(found.map(({ browseName }, index) => [browseName.name, getValue(results[index])]))
      if (values.get(NAMESPACE_URI) === namespaceUri) {
        const [user, all, restrictions] = NAMESPACE_DEFAULTS.map(name => values.get(name))
        return [user, all, restrictions]
      }
    }
    return undefined
  }

  /** Returns the forward References, or none if the Node does not exist or is hidden. */
  private async browse(nodeId: NodeId, referenceTypeId: NodeId): Promise<ReferenceDescription[]> {
    const description = new BrowseDescription()
    description.nodeId = nodeId
    description.browseDirection = BrowseDirectionEnum.Forward
    description.referenceTypeId = referenceTypeId
    description.includeSubtypes = true
    description.nodeClassMask = 0
    description.resultMask = BrowseResultMaskEnum.All

    let [result] = await this.browseService.browse([description])
    const references = [...(result?.references ?? [])]
    while (result?.continuationPoint && result.continuationPoint.byteLength > 0) {
      [result] = await this.browseService.browseNext([result.continuationPoint], false)
      references.push(...(result?.references ?? []))
    }
    return references
  }

  constructor(
    private readonly attributeService: AttributeService,
    private readonly browseService: BrowseService,
  ) {}
}

/** Returns the value of an Attribute, or undefined if the Node does not have it, or the user may not read it. */
function getAttribute(result: DataValue | undefined, attributeId: number, nodeId: NodeId): unknown {
  const statusCode = result?.statusCode ?? StatusCode.Good
  const isExpected =
    statusCode === StatusCode.BadAttributeIdInvalid ||
    // Only administrators may read it, unlike the others.
    (attributeId === AttrIdRolePermissions && isAccessDenied(statusCode))
  if (isBad(statusCode) && !isExpected) {
    throw new ServiceError(
      `Reading the permissions of ${nodeId.toString()} failed: ${StatusCodeToString(statusCode)}`, statusCode,
    )
  }
  return getValue(result)
}

function isAccessDenied(statusCode: number): boolean {
  return statusCode === StatusCode.BadUserAccessDenied || statusCode === StatusCode.BadSecurityModeInsufficient
}

function isBad(statusCode: number): boolean {
  return (statusCode & 0x8000_0000) !== 0
}

function getValue(result: DataValue | undefined): unknown {
  const isUsable = result?.value instanceof Variant && !isBad(result.statusCode ?? StatusCode.Good)
  return isUsable ? (result.value?.value ?? undefined) : undefined
}

function nonEmpty(value: unknown): unknown {
  return Array.isArray(value) && value.length === 0 ? undefined : value
}

function toRolePermissions(value: unknown): RolePermission[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  return value
    .map((element: unknown) => (element instanceof ExtensionObject ? element.data : element))
    .filter(data => data instanceof RolePermissionType)
    .map(({ roleId, permissions }) => ({ roleId, permissions }))
}

function toNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}
