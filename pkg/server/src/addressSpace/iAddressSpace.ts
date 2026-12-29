import type { DataValue, NodeId, RolePermission, StatusCode } from 'opcjs-base'

import type { OpcUaNode } from './node.js'

/** Who may access the Nodes of a namespace that do not define it themselves. */
export type NamespaceAccess = {
  readonly rolePermissions: readonly RolePermission[]
  /** `AccessRestrictionFlags`; 0 if there are none. */
  readonly accessRestrictions: number
}

/**
 * Read-only + write view of the address space used by the Attribute and
 * View service handlers.
 *
 * A concrete implementation is provided by {@link AddressSpace}.
 * Returns a `DataValue` with `StatusCode.BadNodeIdUnknown` when the node does
 * not exist, or `StatusCode.BadAttributeIdInvalid` when the attribute is
 * not defined on the node.
 */
export interface IAddressSpace {
  /**
   * Read a single attribute from a node.
   *
   * @param nodeId - The node to read
   * @param attributeId - The attribute to read (OPC UA attribute ID constant)
   */
  read(nodeId: NodeId, attributeId: number): DataValue

  /**
   * Write a single attribute of a node. Returns `BadNodeIdUnknown` when the
   * node does not exist, `BadAttributeIdInvalid` when the attribute is not
   * defined on the node's NodeClass.
   */
  write(nodeId: NodeId, attributeId: number, value: DataValue): StatusCode

  /** Look up a node by NodeId, for use by the View services. Returns `undefined` when absent. */
  getNode(nodeId: NodeId): OpcUaNode | undefined

  /**
   * Returns `true` when `candidateTypeId` is `baseTypeId` or a (transitive)
   * `HasSubtype` descendant of it. Used by the View services to evaluate
   * `includeSubtypes` filters.
   */
  isSameOrSubtypeOf(candidateTypeId: NodeId, baseTypeId: NodeId): boolean

  /**
   * Returns who may access the Nodes of a namespace that do not define it themselves. Everyone may
   * access them if there is nothing to return, or no such function.
   */
  getNamespaceAccess?(namespaceIndex: number): NamespaceAccess | undefined
}
