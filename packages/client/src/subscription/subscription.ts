/**
 * A server-created subscription handle.
 *
 * The revision values are the values accepted by the server, and may differ from the
 * values requested during subscription creation.
 */
export type Subscription = {
  readonly subscriptionId: number
  readonly revisedPublishingInterval: number
  readonly revisedLifetimeCount: number
  readonly revisedMaxKeepAliveCount: number

  /** Requests ConditionRefresh for the subscription. */
  conditionRefresh(): Promise<void>

  /** Deletes the subscription and stops its Publish loop. */
  delete(): Promise<void>
}
