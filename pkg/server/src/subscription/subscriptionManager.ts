import {
  type ILogger,
  type NodeId,
  MonitoringModeEnum,
  SamplingIntervalDiagnosticsDataType,
  StatusCode,
  getLogger,
} from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import type { ServerEvent } from '../events/serverEvent.js'
import {
  answer,
  makePublishError,
  type PendingPublishRequest,
  PublishRequestQueue,
} from './publishRequestQueue.js'
import {
  type RevisedSubscriptionParameters,
  Subscription,
  reviseSubscriptionParameters,
} from './subscription.js'

/** Limit for clients that do not set one. More Notifications are split into several messages. */
const DEFAULT_MAX_NOTIFICATIONS_PER_PUBLISH = 1000

const MAX_SUBSCRIPTION_ID = 0xffff_ffff

/**
 * Owns all live {@link Subscription} instances of a server.
 *
 * Subscriptions are keyed by `subscriptionId` and also indexed by the
 * authentication-token of the owning session so they can be removed when a
 * session is closed (Part 4 §5.6.4 CloseSession with `deleteSubscriptions=true`).
 */
export class SubscriptionManager {
  private readonly logger: ILogger
  private readonly subscriptions = new Map<number, Subscription>()
  /** authToken.toString() → set of subscriptionIds owned by that session. */
  private readonly bySession = new Map<string, Set<number>>()
  /** authToken.toString() → the session's shared Publish-request queue (Part 4 §5.14.5). */
  private readonly publishQueues = new Map<string, PublishRequestQueue>()
  /**
   * Starts at a random ID, so that clients do not mistake a Subscription for one they had before the
   * server was restarted (Part 4 §5.14.2.2).
   */
  private nextSubscriptionId = 1 + Math.floor(Math.random() * 0x7fff_ffff)

  constructor(public readonly addressSpace: IAddressSpace) {
    this.logger = getLogger('subscription.SubscriptionManager')
  }

  /**
   * Creates a new subscription owned by the given session.
   *
   * The requested parameters are revised by {@link reviseSubscriptionParameters}.
   */
  createSubscription(args: {
    ownerAuthToken: NodeId
    requestedPublishingInterval: number
    requestedMaxKeepAliveCount: number
    requestedLifetimeCount: number
    maxNotificationsPerPublish: number
    publishingEnabled: boolean
    priority: number
  }): Subscription {
    const revised = reviseSubscriptionParameters({
      publishingInterval: args.requestedPublishingInterval,
      maxKeepAliveCount: args.requestedMaxKeepAliveCount,
      lifetimeCount: args.requestedLifetimeCount,
    })

    const subscriptionId = this.takeSubscriptionId()
    const tokenKey = args.ownerAuthToken.toString()

    let publishQueue = this.publishQueues.get(tokenKey)
    if (publishQueue === undefined) {
      publishQueue = new PublishRequestQueue()
      this.publishQueues.set(tokenKey, publishQueue)
    }

    const subscription = new Subscription(
      subscriptionId,
      tokenKey,
      revised.publishingInterval,
      revised.maxKeepAliveCount,
      revised.lifetimeCount,
      args.maxNotificationsPerPublish || DEFAULT_MAX_NOTIFICATIONS_PER_PUBLISH,
      args.publishingEnabled,
      args.priority,
      publishQueue,
      this.addressSpace,
      id => this.deleteSubscription(id),
    )

    this.subscriptions.set(subscriptionId, subscription)
    let owned = this.bySession.get(tokenKey)
    if (owned === undefined) {
      owned = new Set()
      this.bySession.set(tokenKey, owned)
    }
    owned.add(subscriptionId)
    publishQueue.subscriptionCount = owned.size

    this.logger.debug(
      `Subscription ${subscriptionId} created (publishingInterval=${revised.publishingInterval}ms)`,
    )
    return subscription
  }

  /** Applies the parameters of a ModifySubscription request, and returns the revised ones. */
  modifySubscription(
    subscription: Subscription,
    requested: RevisedSubscriptionParameters,
    maxNotificationsPerPublish: number,
    priority: number,
  ): RevisedSubscriptionParameters {
    const revised = reviseSubscriptionParameters(requested)
    subscription.modify(
      revised,
      maxNotificationsPerPublish || DEFAULT_MAX_NOTIFICATIONS_PER_PUBLISH,
      priority,
    )
    return revised
  }

  private takeSubscriptionId(): number {
    let id = this.nextSubscriptionId
    while (id === 0 || this.subscriptions.has(id)) {
      id = id === MAX_SUBSCRIPTION_ID ? 1 : id + 1
    }
    this.nextSubscriptionId = id === MAX_SUBSCRIPTION_ID ? 1 : id + 1
    return id
  }

  /**
   * Answers a Publish request as soon as one of the Subscriptions of the Session has something to
   * send, or at once with `Bad_NoSubscription` if there is none (Part 4 §5.14.5).
   */
  publish(authToken: NodeId, request: PendingPublishRequest): void {
    const key = authToken.toString()
    const queue = this.publishQueues.get(key)
    if (queue === undefined) {
      answer(request, makePublishError(StatusCode.BadNoSubscription))
      return
    }
    queue.add(request)
    this.removeUnusedQueue(key, queue)
  }

  /** To be called when a Session uses another channel, as the previous one cannot transport responses. */
  onChannelChanged(authToken: NodeId, channelId: number): void {
    this.publishQueues.get(authToken.toString())?.discard((id) => id !== channelId)
  }

  /** To be called when a channel has ended. Its Session may continue on another one. */
  onChannelClosed(channelId: number): void {
    for (const queue of this.publishQueues.values()) {
      queue.discard((id) => id === channelId)
    }
  }

  /** Returns the subscription, or undefined if not found. */
  get(subscriptionId: number): Subscription | undefined {
    return this.subscriptions.get(subscriptionId)
  }

  /**
   * Returns the subscription if it exists and belongs to the given session.
   * Returns undefined otherwise (the caller must convert to the appropriate
   * service-result StatusCode).
   *
   * Only for service calls of the client: they prove that it still uses the Subscription, which
   * therefore starts its lifetime again (Part 4 §5.14.1.1).
   */
  getOwned(subscriptionId: number, ownerAuthToken: NodeId): Subscription | undefined {
    const sub = this.subscriptions.get(subscriptionId)
    if (sub === undefined) return undefined
    if (sub.ownerAuthToken !== ownerAuthToken.toString()) return undefined
    sub.resetLifetime()
    return sub
  }

  /**
   * Deletes one subscription, releases its resources, and unlinks it from the
   * owning session. When this was the session's last Subscription, any
   * Publish requests still parked on the session's queue are resolved with
   * `Bad_NoSubscription` and the queue is discarded.  Idempotent.
   */
  deleteSubscription(subscriptionId: number): StatusCode {
    const sub = this.subscriptions.get(subscriptionId)
    if (sub === undefined) return StatusCode.BadSubscriptionIdInvalid
    sub.dispose()
    this.subscriptions.delete(subscriptionId)
    const owned = this.bySession.get(sub.ownerAuthToken)
    if (owned !== undefined) {
      owned.delete(subscriptionId)
      const queue = this.publishQueues.get(sub.ownerAuthToken)
      if (queue !== undefined) {
        queue.subscriptionCount = owned.size
        this.removeUnusedQueue(sub.ownerAuthToken, queue)
      }
      if (owned.size === 0) {
        this.bySession.delete(sub.ownerAuthToken)
      }
    }
    this.logger.debug(`Subscription ${subscriptionId} deleted`)
    return StatusCode.Good
  }

  /**
   * To be called when a Session has ended. Its Publish requests are answered with
   * `Bad_SessionClosed` (Part 4 §5.7.4.1). Subscriptions that are not deleted end with their lifetime.
   */
  endSession(authToken: NodeId, { deleteSubscriptions }: { deleteSubscriptions: boolean }): void {
    const key = authToken.toString()
    const owned = this.bySession.get(key) ?? new Set()
    this.publishQueues.get(key)?.drain(StatusCode.BadSessionClosed)
    this.publishQueues.delete(key)
    this.bySession.delete(key)
    if (deleteSubscriptions) {
      for (const id of owned) {
        this.deleteSubscription(id)
      }
    }
  }

  /** Removes the queue of a Session without Subscriptions, unless the client has yet to be told why. */
  private removeUnusedQueue(key: string, queue: PublishRequestQueue): void {
    if (queue.subscriptionCount === 0 && !queue.hasStatusChanges) {
      queue.drain(StatusCode.BadNoSubscription)
      this.publishQueues.delete(key)
    }
  }

  /** Disposes all subscriptions (server shutdown). */
  disposeAll(): void {
    for (const sub of this.subscriptions.values()) {
      sub.dispose()
    }
    for (const queue of this.publishQueues.values()) {
      queue.drain(StatusCode.BadSessionClosed)
    }
    this.subscriptions.clear()
    this.bySession.clear()
    this.publishQueues.clear()
  }

  /**
   * Marks every MonitoredItem (of any Subscription) observing the `Value`
   * attribute of `nodeId` so their next reported DataValue carries the
   * `SemanticsChanged` StatusCode bit (Base Info SemanticChange Bit CU).
   */
  notifySemanticChange(nodeId: NodeId): void {
    for (const sub of this.subscriptions.values()) {
      sub.notifySemanticChange(nodeId)
    }
  }

  /** Offers an Event to the monitored items of all Subscriptions. */
  dispatchEvent(event: ServerEvent): void {
    for (const sub of this.subscriptions.values()) {
      sub.dispatchEvent(event)
    }
  }

  /**
   * Aggregates the sampling interval in use by every live, non-disabled
   * MonitoredItem across every Subscription, for the
   * `SamplingIntervalDiagnosticsArray` (Base Info Fixed SamplingInterval CU).
   */
  getSamplingIntervalDiagnostics(): SamplingIntervalDiagnosticsDataType[] {
    const byInterval = new Map<number, { monitoredItemCount: number; disabledMonitoredItemCount: number }>()
    for (const sub of this.subscriptions.values()) {
      for (const { samplingInterval, monitoringMode } of sub.monitoredItemDiagnostics()) {
        let entry = byInterval.get(samplingInterval)
        if (entry === undefined) {
          entry = { monitoredItemCount: 0, disabledMonitoredItemCount: 0 }
          byInterval.set(samplingInterval, entry)
        }
        entry.monitoredItemCount += 1
        if (monitoringMode === MonitoringModeEnum.Disabled) {
          entry.disabledMonitoredItemCount += 1
        }
      }
    }

    return [...byInterval.entries()].map(([samplingInterval, entry]) => {
      const diag = new SamplingIntervalDiagnosticsDataType()
      diag.samplingInterval = samplingInterval
      diag.monitoredItemCount = entry.monitoredItemCount
      diag.maxMonitoredItemCount = entry.monitoredItemCount
      diag.disabledMonitoredItemCount = entry.disabledMonitoredItemCount
      return diag
    })
  }

  /** Test/observability helper: number of live subscriptions. */
  get count(): number {
    return this.subscriptions.size
  }
}
