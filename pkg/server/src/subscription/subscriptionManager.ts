import {
  type ILogger,
  type NodeId,
  MessageSecurityModeEnum,
  MonitoringModeEnum,
  SamplingIntervalDiagnosticsDataType,
  StatusCode,
  TransferResult,
  getLogger,
} from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { DEFAULT_SERVER_LIMITS, type ServerLimits } from '../configuration/serverLimits.js'
import { SubscriptionCounters } from '../diagnostics/subscriptionCounters.js'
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
  type SubscriptionOwner,
  reviseSubscriptionParameters,
} from './subscription.js'

/** Limit for clients that do not set one. More Notifications are split into several messages. */
const DEFAULT_MAX_NOTIFICATIONS_PER_PUBLISH = 1000

const MAX_SUBSCRIPTION_ID = 0xffff_ffff

/** Is told about changes of the Subscriptions, except when the server stops. */
export type SubscriptionObserver = {
  onCreated(subscription: Subscription): void
  onTransferred(subscription: Subscription, previousSessionId: NodeId): void
  onDeleted(subscription: Subscription): void
}

/**
 * Owns all live {@link Subscription} instances of a server.
 *
 * Subscriptions are keyed by `subscriptionId` and also indexed by the
 * authentication-token of the owning session so they can be removed when a
 * session is closed (Part 4 §5.6.4 CloseSession with `deleteSubscriptions=true`).
 */
export class SubscriptionManager {
  /** Is told about changes, for the diagnostics. */
  observer?: SubscriptionObserver
  /** Whether the counters of the subscriptions are active. */
  isCounting: () => boolean = () => false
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

  constructor(
    public readonly addressSpace: IAddressSpace,
    private readonly limits: Readonly<ServerLimits> = DEFAULT_SERVER_LIMITS,
  ) {
    this.logger = getLogger('subscription.SubscriptionManager')
  }

  /** Whether the server and the Session may have another Subscription. */
  canCreateSubscription(authToken: NodeId): boolean {
    return this.subscriptions.size < this.limits.maxSubscriptions && this.hasRoomForSubscription(authToken)
  }

  private hasRoomForSubscription(authToken: NodeId): boolean {
    return (this.bySession.get(authToken.toString())?.size ?? 0) < this.limits.maxSubscriptionsPerSession
  }

  /** Number of monitored items that can be added to the Subscription. */
  getFreeMonitoredItems(subscription: Subscription): number {
    let total = 0
    for (const { monitoredItemCount } of this.subscriptions.values()) {
      total += monitoredItemCount
    }
    const { maxMonitoredItems, maxMonitoredItemsPerSubscription } = this.limits
    return Math.min(maxMonitoredItems - total, maxMonitoredItemsPerSubscription - subscription.monitoredItemCount)
  }

  /**
   * Creates a new subscription owned by the given session. The limits are not checked, see
   * {@link canCreateSubscription}.
   *
   * The requested parameters are revised by {@link reviseSubscriptionParameters}.
   */
  createSubscription(args: {
    owner: SubscriptionOwner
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
    const tokenKey = args.owner.authenticationToken.toString()
    const publishQueue = this.ensureQueue(tokenKey)

    const subscription = new Subscription(
      subscriptionId,
      args.owner,
      revised.publishingInterval,
      revised.maxKeepAliveCount,
      revised.lifetimeCount,
      args.maxNotificationsPerPublish || DEFAULT_MAX_NOTIFICATIONS_PER_PUBLISH,
      args.publishingEnabled,
      args.priority,
      publishQueue,
      this.addressSpace,
      id => this.deleteSubscription(id),
      new SubscriptionCounters(() => this.isCounting()),
    )

    this.subscriptions.set(subscriptionId, subscription)
    this.link(subscriptionId, tokenKey, publishQueue)

    this.logger.debug(
      `Subscription ${subscriptionId} created (publishingInterval=${revised.publishingInterval}ms)`,
    )
    this.observer?.onCreated(subscription)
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

  /** All subscriptions, or those of one Session. */
  getSubscriptions(authToken?: NodeId): Subscription[] {
    if (authToken === undefined) {
      return [...this.subscriptions.values()]
    }
    const ids = this.bySession.get(authToken.toString()) ?? []
    return [...ids].map(id => this.subscriptions.get(id)).filter(subscription => subscription !== undefined)
  }

  /** Number of Publish requests of a Session that wait for an answer. */
  getPublishRequestCount(authToken: NodeId): number {
    return this.publishQueues.get(authToken.toString())?.requestCount ?? 0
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
   * Moves a Subscription with its messages and monitored items to the Session `owner`
   * (`TransferSubscriptions`, Part 4 §5.14.7). Its previous Session may have ended.
   *
   * @param sendInitialValues - Whether to report the current values of items even if nothing changed.
   */
  transferSubscription(subscriptionId: number, owner: SubscriptionOwner, sendInitialValues: boolean): TransferResult {
    const subscription = this.subscriptions.get(subscriptionId)
    if (subscription === undefined) {
      return makeTransferResult(StatusCode.BadSubscriptionIdInvalid)
    }
    subscription.counters.add('transferRequestCount')
    const key = owner.authenticationToken.toString()
    const previousKey = subscription.ownerAuthToken
    if (previousKey === key) {
      subscription.resetLifetime()
      return makeTransferResult(StatusCode.BadNothingToDo)
    }
    if (!isSameClient(subscription.owner, owner)) {
      return makeTransferResult(StatusCode.BadUserAccessDenied)
    }
    if (!this.hasRoomForSubscription(owner.authenticationToken)) {
      return makeTransferResult(StatusCode.BadTooManySubscriptions)
    }

    const queue = this.ensureQueue(key)
    const { sessionId: previousSessionId, clientApplicationUri } = subscription.owner
    subscription.counters.add(
      clientApplicationUri === owner.clientApplicationUri ? 'transferredToSameClientCount' : 'transferredToAltClientCount',
    )
    subscription.transferTo(owner, queue)
    this.link(subscriptionId, key, queue)
    this.publishQueues.get(previousKey)?.sendStatusChange(subscription.createTransferNotice())
    this.unlink(subscriptionId, previousKey)
    if (sendInitialValues) {
      subscription.repeatLastValues()
    }
    this.observer?.onTransferred(subscription, previousSessionId)
    this.logger.debug(`Subscription ${subscriptionId} transferred`)
    return makeTransferResult(StatusCode.Good, subscription.availableSequenceNumbers)
  }

  private ensureQueue(key: string): PublishRequestQueue {
    let queue = this.publishQueues.get(key)
    if (queue === undefined) {
      queue = new PublishRequestQueue()
      this.publishQueues.set(key, queue)
    }
    return queue
  }

  private link(subscriptionId: number, key: string, queue: PublishRequestQueue): void {
    const owned = this.bySession.get(key) ?? new Set<number>()
    this.bySession.set(key, owned)
    owned.add(subscriptionId)
    queue.subscriptionCount = owned.size
  }

  /** Reverts {@link link}. Does nothing if the Session has ended. */
  private unlink(subscriptionId: number, key: string): void {
    const owned = this.bySession.get(key)
    if (owned === undefined) return
    owned.delete(subscriptionId)
    const queue = this.publishQueues.get(key)
    if (queue !== undefined) {
      queue.subscriptionCount = owned.size
      this.removeUnusedQueue(key, queue)
    }
    if (owned.size === 0) {
      this.bySession.delete(key)
    }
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
    this.unlink(subscriptionId, sub.ownerAuthToken)
    this.observer?.onDeleted(sub)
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

/**
 * Whether two Sessions belong to the same client, so that one may take over the Subscriptions of the
 * other. Anonymous users can only be told apart by their application, whose URI is only proven on
 * secured channels (Part 4 §5.14.7.1).
 */
function isSameClient(a: SubscriptionOwner, b: SubscriptionOwner): boolean {
  if (a.userName !== undefined || b.userName !== undefined) {
    return a.userName === b.userName
  }
  return isSecured(a) && isSecured(b) && a.clientApplicationUri === b.clientApplicationUri
}

function isSecured({ security: { mode } }: SubscriptionOwner): boolean {
  return mode === MessageSecurityModeEnum.Sign || mode === MessageSecurityModeEnum.SignAndEncrypt
}

function makeTransferResult(statusCode: StatusCode, availableSequenceNumbers: number[] = []): TransferResult {
  const result = new TransferResult()
  result.statusCode = statusCode
  result.availableSequenceNumbers = availableSequenceNumbers
  return result
}
