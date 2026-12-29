/**
 * What clients can demand from the server at most. Clients can read the values in
 * `Server/ServerCapabilities`, and the ones per request in its `OperationLimits`.
 *
 * @see OPC UA Part 5 §6.3.2 and §6.3.11
 */
export type ServerLimits = {
  /** Attributes per `Read` request. Default: 1000. */
  maxNodesPerRead: number
  /** Attributes per `Write` request. Default: 1000. */
  maxNodesPerWrite: number
  /** Methods per `Call` request. Default: 1000. */
  maxNodesPerMethodCall: number
  /** Nodes per `Browse` request, and continuation points per `BrowseNext` request. Default: 1000. */
  maxNodesPerBrowse: number
  /** Nodes per `RegisterNodes` or `UnregisterNodes` request. Default: 1000. */
  maxNodesPerRegisterNodes: number
  /** Paths per `TranslateBrowsePathsToNodeIds` request. Default: 1000. */
  maxNodesPerTranslateBrowsePathsToNodeIds: number
  /** Items per request that creates, modifies, deletes or links monitored items. Default: 1000. */
  maxMonitoredItemsPerCall: number
  /** Subscriptions of all sessions together. Default: 1000. */
  maxSubscriptions: number
  /** Default: 100. */
  maxSubscriptionsPerSession: number
  /** Monitored items of all subscriptions together. Default: 10 000. */
  maxMonitoredItems: number
  /** Default: 1000. */
  maxMonitoredItemsPerSubscription: number
  /** Unfinished `Browse` operations per session. Default: 10, at most 65 535. */
  maxBrowseContinuationPoints: number
}

/** The limits that apply unless the configuration has other ones. */
export const DEFAULT_SERVER_LIMITS: Readonly<ServerLimits> = {
  maxNodesPerRead: 1000,
  maxNodesPerWrite: 1000,
  maxNodesPerMethodCall: 1000,
  maxNodesPerBrowse: 1000,
  maxNodesPerRegisterNodes: 1000,
  maxNodesPerTranslateBrowsePathsToNodeIds: 1000,
  maxMonitoredItemsPerCall: 1000,
  maxSubscriptions: 1000,
  maxSubscriptionsPerSession: 100,
  maxMonitoredItems: 10_000,
  maxMonitoredItemsPerSubscription: 1000,
  maxBrowseContinuationPoints: 10,
}

const MAX_UINT16 = 0xffff
const MAX_UINT32 = 0xffff_ffff

/** Throws if a limit could not be reported to clients. Zero is not allowed (OPC UA Part 5 §6.3.11). */
export function checkServerLimits(limits: Readonly<ServerLimits>): void {
  for (const [name, value] of Object.entries(limits)) {
    const max = name === 'maxBrowseContinuationPoints' ? MAX_UINT16 : MAX_UINT32
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new RangeError(`The limit ${name} has to be an integer from 1 to ${max}, not ${value}`)
    }
  }
}
