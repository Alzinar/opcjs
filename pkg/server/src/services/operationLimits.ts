import {
  BrowseNextRequest,
  BrowseRequest,
  CallRequest,
  CreateMonitoredItemsRequest,
  DeleteMonitoredItemsRequest,
  type IOpcType,
  ModifyMonitoredItemsRequest,
  ReadRequest,
  RegisterNodesRequest,
  SetMonitoringModeRequest,
  SetTriggeringRequest,
  TranslateBrowsePathsToNodeIdsRequest,
  UnregisterNodesRequest,
  WriteRequest,
} from 'opcjs-base'

import type { ServerLimits } from '../configuration/serverLimits.js'

/** Whether the request has more operations than `OperationLimits` allows (OPC UA Part 5 §6.3.11). */
export function hasTooManyOperations(request: IOpcType, limits: Readonly<ServerLimits>): boolean {
  if (request instanceof ReadRequest) return exceeds(limits.maxNodesPerRead, request.nodesToRead)
  if (request instanceof WriteRequest) return exceeds(limits.maxNodesPerWrite, request.nodesToWrite)
  if (request instanceof CallRequest) return exceeds(limits.maxNodesPerMethodCall, request.methodsToCall)
  if (request instanceof BrowseRequest) return exceeds(limits.maxNodesPerBrowse, request.nodesToBrowse)
  if (request instanceof BrowseNextRequest) return exceeds(limits.maxNodesPerBrowse, request.continuationPoints)
  if (request instanceof RegisterNodesRequest) return exceeds(limits.maxNodesPerRegisterNodes, request.nodesToRegister)
  if (request instanceof UnregisterNodesRequest) return exceeds(limits.maxNodesPerRegisterNodes, request.nodesToUnregister)
  if (request instanceof TranslateBrowsePathsToNodeIdsRequest) {
    return exceeds(limits.maxNodesPerTranslateBrowsePathsToNodeIds, request.browsePaths)
  }
  if (request instanceof CreateMonitoredItemsRequest) return exceeds(limits.maxMonitoredItemsPerCall, request.itemsToCreate)
  if (request instanceof ModifyMonitoredItemsRequest) return exceeds(limits.maxMonitoredItemsPerCall, request.itemsToModify)
  if (request instanceof DeleteMonitoredItemsRequest || request instanceof SetMonitoringModeRequest) {
    return exceeds(limits.maxMonitoredItemsPerCall, request.monitoredItemIds)
  }
  if (request instanceof SetTriggeringRequest) {
    return exceeds(limits.maxMonitoredItemsPerCall, request.linksToAdd, request.linksToRemove)
  }
  return false
}

/**
 * Whether the request does not contain any operation. The services for methods and subscriptions check that
 * themselves, because they verify other parameters first.
 */
export function hasNothingToDo(request: IOpcType): boolean {
  if (request instanceof ReadRequest) return isEmpty(request.nodesToRead)
  if (request instanceof WriteRequest) return isEmpty(request.nodesToWrite)
  if (request instanceof BrowseRequest) return isEmpty(request.nodesToBrowse)
  if (request instanceof BrowseNextRequest) return isEmpty(request.continuationPoints)
  if (request instanceof TranslateBrowsePathsToNodeIdsRequest) return isEmpty(request.browsePaths)
  if (request instanceof RegisterNodesRequest) return isEmpty(request.nodesToRegister)
  if (request instanceof UnregisterNodesRequest) return isEmpty(request.nodesToUnregister)
  return false
}

/** An encoded array can also be null. */
function isEmpty(list: readonly unknown[] | null | undefined): boolean {
  return (list?.length ?? 0) === 0
}

function exceeds(limit: number, ...lists: (readonly unknown[] | null | undefined)[]): boolean {
  return lists.reduce((sum, list) => sum + (list?.length ?? 0), 0) > limit
}
