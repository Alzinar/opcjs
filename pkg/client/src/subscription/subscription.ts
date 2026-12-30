import type { NodeId, StatusCode } from 'opcjs-base'

/** A node that the server refuses to monitor. */
export type FailedItem = {
  readonly id: NodeId
  /** Reason, e.g. `BadNodeIdUnknown`. */
  readonly statusCode: StatusCode
}

/**
 * A server-created subscription handle.
 *
 * The revision values are the values accepted by the server, and may differ from the
 * values requested during subscription creation. If the server loses the subscription, the client
 * creates it again. The handle stays the same then, but its properties change.
 */
export type Subscription = {
  readonly subscriptionId: number
  readonly revisedPublishingInterval: number
  readonly revisedLifetimeCount: number
  readonly revisedMaxKeepAliveCount: number
  /** Nodes that nothing will be reported for. Empty if the server monitors all of them. */
  readonly failedItems: readonly FailedItem[]

  /** Requests ConditionRefresh for the subscription. */
  conditionRefresh(): Promise<void>

  /** Deletes the subscription and stops its Publish loop. */
  delete(): Promise<void>
}
