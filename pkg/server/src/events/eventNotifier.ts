import { NodeId } from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { ObjectIds, ReferenceTypeIds } from '../addressSpace/wellKnownIds.js'

const SERVER = NodeId.newNumeric(0, ObjectIds.Server).toString()
const HAS_EVENT_SOURCE = NodeId.newNumeric(0, ReferenceTypeIds.HasEventSource)
const HAS_NOTIFIER = NodeId.newNumeric(0, ReferenceTypeIds.HasNotifier)

/**
 * Whether clients that subscribe to `notifierId` get the Events of `sourceNode`: all Events come from the
 * Server object, and any other notifier has its own and those of the Nodes that it references with
 * HasNotifier or HasEventSource, directly or not.
 *
 * @see OPC UA Part 3 §7.17 and §7.18
 */
export function isNotifierOf(addressSpace: IAddressSpace, notifierId: NodeId, sourceNode: NodeId): boolean {
  const notifier = notifierId.toString()
  if (notifier === SERVER) {
    return true
  }
  const seen = new Set<string>()
  const remaining = [sourceNode]
  for (let nodeId = remaining.pop(); nodeId !== undefined; nodeId = remaining.pop()) {
    const key = nodeId.toString()
    if (key === notifier) {
      return true
    }
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    for (const { isForward, referenceTypeId, targetNodeId } of addressSpace.getNode(nodeId)?.getReferences() ?? []) {
      if (
        !isForward &&
        (addressSpace.isSameOrSubtypeOf(referenceTypeId, HAS_EVENT_SOURCE) ||
          addressSpace.isSameOrSubtypeOf(referenceTypeId, HAS_NOTIFIER))
      ) {
        remaining.push(targetNodeId)
      }
    }
  }
  return false
}
