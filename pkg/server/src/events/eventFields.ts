import { NodeId } from 'opcjs-base'
import type { QualifiedName } from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { VariableNode } from '../addressSpace/node.js'
import type { OpcUaNode } from '../addressSpace/node.js'
import { ObjectTypeIds, ReferenceTypeIds } from '../addressSpace/wellKnownIds.js'

const HAS_SUBTYPE = NodeId.newNumeric(0, ReferenceTypeIds.HasSubtype)
const AGGREGATES = NodeId.newNumeric(0, ReferenceTypeIds.Aggregates)
export const BASE_EVENT_TYPE = NodeId.newNumeric(0, ObjectTypeIds.BaseEventType)

/** Name of a field as in `EventDescription.fields`, e.g. `EnabledState/Id` or `2:BatchId`. */
export function formatFieldName(browsePath: readonly QualifiedName[]): string {
  return browsePath
    .map(({ namespaceIndex, name }) => (namespaceIndex === 0 ? name : `${namespaceIndex}:${name}`))
    .join('/')
}

/** Finds the fields that Events of a type have, including those of its supertypes, by their name. */
export function findEventFields(addressSpace: IAddressSpace, eventType: NodeId): Map<string, VariableNode> {
  const fields = new Map<string, VariableNode>()
  const seen = new Set<string>()
  let typeNode = addressSpace.getNode(eventType)
  while (typeNode !== undefined && !seen.has(typeNode.nodeId.toString())) {
    seen.add(typeNode.nodeId.toString())
    collectFields(addressSpace, typeNode, [], fields)
    typeNode = findSubtypeNeighbours(addressSpace, typeNode, false)[0]
  }
  return fields
}

/** Finds a field in a type of Event, or in any type of Event if `eventType` is BaseEventType. */
export function findEventField(
  addressSpace: IAddressSpace,
  eventType: NodeId,
  browsePath: readonly QualifiedName[],
): VariableNode | undefined {
  const name = formatFieldName(browsePath)
  const field = findEventFields(addressSpace, eventType).get(name)
  if (field !== undefined || eventType.toString() !== BASE_EVENT_TYPE.toString()) {
    return field
  }
  const seen = new Set<string>()
  const remaining = [addressSpace.getNode(eventType)]
  for (let typeNode = remaining.pop(); typeNode !== undefined; typeNode = remaining.pop()) {
    if (seen.has(typeNode.nodeId.toString())) {
      continue
    }
    seen.add(typeNode.nodeId.toString())
    const fields = new Map<string, VariableNode>()
    collectFields(addressSpace, typeNode, [], fields)
    const found = fields.get(name)
    if (found !== undefined) {
      return found
    }
    remaining.push(...findSubtypeNeighbours(addressSpace, typeNode, true))
  }
  return undefined
}

function collectFields(
  addressSpace: IAddressSpace,
  parent: OpcUaNode,
  ancestors: readonly OpcUaNode[],
  fields: Map<string, VariableNode>,
): void {
  for (const { isForward, referenceTypeId, targetNodeId } of parent.getReferences()) {
    const child = addressSpace.getNode(targetNodeId)
    if (
      isForward &&
      child instanceof VariableNode &&
      !ancestors.includes(child) &&
      addressSpace.isSameOrSubtypeOf(referenceTypeId, AGGREGATES)
    ) {
      const path = [...ancestors, child]
      const name = formatFieldName(path.map(({ browseName }) => browseName))
      // A subtype comes first and may define a field of its supertype more precisely.
      if (!fields.has(name)) {
        fields.set(name, child)
      }
      collectFields(addressSpace, child, path, fields)
    }
  }
}

function findSubtypeNeighbours(addressSpace: IAddressSpace, node: OpcUaNode, isForward: boolean): OpcUaNode[] {
  return node
    .getReferences()
    .filter(
      reference =>
        reference.isForward === isForward && reference.referenceTypeId.toString() === HAS_SUBTYPE.toString(),
    )
    .map(reference => addressSpace.getNode(reference.targetNodeId))
    .filter(neighbour => neighbour !== undefined)
}
