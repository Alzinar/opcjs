import {
  DataChangeNotification,
  DiagnosticInfo,
  type EventFieldList,
  EventNotificationList,
  ExtensionObject,
  type ILogger,
  type NodeId,
  MonitoringModeEnum,
  type MonitoredItemNotification,
  NotificationMessage,
  PublishResponse,
  StatusChangeNotification,
  StatusCode,
  getLogger,
} from 'opcjs-base'

import { AttributeId } from '../addressSpace/node.js'
import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import type { EventFilterEvaluator } from '../events/eventFilterEvaluator.js'
import type { ServerEvent } from '../events/serverEvent.js'
import { makeResponseHeader } from '../services/responseHeader.js'
import type { DataChangeDetector } from './dataChangeDetector.js'
import { EventMonitoredItem, type EventMonitoredItemArgs } from './eventMonitoredItem.js'
import { MonitoredItem } from './monitoredItem.js'
import { answer, type PendingPublishRequest, type Publisher, type PublishRequestQueue } from './publishRequestQueue.js'

/** Default revision bounds for `requestedPublishingInterval` (ms). OPC UA Part 4 §5.14.2. */
const MIN_PUBLISHING_INTERVAL_MS = 50
const MAX_PUBLISHING_INTERVAL_MS = 3_600_000

/** Default bounds for the subscription lifetime counter. */
const MIN_KEEP_ALIVE_COUNT = 1
const MIN_LIFETIME_COUNT = 3
const MAX_LIFETIME_COUNT = 0x7fff_ffff
/** The lifetime has to be at least three times as long (Part 4 §5.14.2.2). */
const MAX_KEEP_ALIVE_COUNT = Math.floor(MAX_LIFETIME_COUNT / 3)

/** NotificationMessages kept for Republish, per Publish request that can be queued (Part 4 §5.14.1.1). */
const RETAINED_MESSAGES_PER_REQUEST = 2

const MAX_SEQUENCE_NUMBER = 0xffff_ffff

/**
 * Server-side state for a single OPC UA Subscription.
 *
 * Implements the state table of Part 4 §5.14.1.2. In every publishing cycle, it samples its items and
 * sends a message if
 *  - there are Notifications, unless publishing is disabled,
 *  - it is the first cycle, so that the client knows that the Subscription works, or
 *  - nothing was sent for `maxKeepAliveCount` cycles.
 *
 * Messages are responses to the Publish requests of the Session ({@link PublishRequestQueue}). If there
 * is none, the Subscription is late and answers the next one at once. After `lifetimeCount` cycles
 * without any request or other sign of the client, it ends.
 *
 * Sampling intervals are revised to `publishingInterval` to keep timer
 * bookkeeping minimal; this is permitted by the spec because the server
 * may revise any client request.
 */
export class Subscription implements Publisher {
  private readonly logger: ILogger
  private readonly monitoredItems = new Map<number, MonitoredItem | EventMonitoredItem>()
  /** Retained notification messages for potential Republish requests. */
  private readonly retained: NotificationMessage[] = []
  /** Cycles since the last message. */
  private keepAliveCounter = 0
  /** Cycles since the last sign of the client. */
  private lifetimeCounter = 0
  /** Whether the client knows that the Subscription works. */
  private hasSentMessage = false
  /** Whether a message is due, but there was no Publish request for it. */
  private isLate = false
  /** Next NotificationMessage sequence number to assign (starts at 1, Part 4 §7.32). */
  private nextSequenceNumber = 1
  /** Next monitored-item ID to assign within this subscription. */
  private nextMonitoredItemId = 1
  /** True once `dispose()` has been called. */
  private disposed = false
  /** Active publishing timer handle. */
  private timer?: ReturnType<typeof setInterval>

  constructor(
    public readonly subscriptionId: number,
    /** authenticationToken of the session that owns this subscription. */
    public readonly ownerAuthToken: string,
    /** Revised publishingInterval (ms). Mutable — {@link modify} may re-arm the timer. */
    public revisedPublishingInterval: number,
    public revisedMaxKeepAliveCount: number,
    public revisedLifetimeCount: number,
    public maxNotificationsPerPublish: number,
    private publishingEnabled: boolean,
    public priority: number,
    /** Publish requests of the Session, shared with its other Subscriptions. */
    private readonly publishQueue: PublishRequestQueue,
    private readonly addressSpace: IAddressSpace,
    /** Invoked when the subscription lifetime expires; the manager removes us. */
    private readonly onExpired: (subscriptionId: number) => void,
  ) {
    this.logger = getLogger(`subscription.${subscriptionId}`)
    this.start()
  }

  /**
   * Starts the publishing timer.  Called from the constructor and not
   * intended to be invoked directly.
   */
  private start(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => this.onPublishingTick(), this.revisedPublishingInterval)
    // setInterval keeps the Node event loop alive; unref so server.close() works
    // even with active subscriptions.
    if (typeof (this.timer as { unref?: () => void })?.unref === 'function') {
      ;(this.timer as unknown as { unref: () => void }).unref()
    }
  }

  /** Stops the running publishing timer, if any, so it can be re-armed with a new interval. */
  private stopTimer(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /**
   * Applies the parameters of a ModifySubscription request and re-arms the publishing timer, so that
   * they take effect immediately (Part 4 §5.14.3.1).
   */
  modify(revised: RevisedSubscriptionParameters, maxNotificationsPerPublish: number, priority: number): void {
    if (this.disposed) return
    this.revisedPublishingInterval = revised.publishingInterval
    this.revisedMaxKeepAliveCount = revised.maxKeepAliveCount
    this.revisedLifetimeCount = revised.lifetimeCount
    this.maxNotificationsPerPublish = maxNotificationsPerPublish
    this.priority = priority
    if (this.keepAliveCounter >= revised.maxKeepAliveCount) {
      this.keepAliveCounter = 0
    }
    this.resetLifetime()
    this.stopTimer()
    this.start()
    this.logger.debug(
      `Subscription ${this.subscriptionId} modified (publishingInterval=${revised.publishingInterval}ms)`,
    )
  }

  /** Enables or disables NotificationMessages. The items are sampled and keep-alives are sent in any case. */
  setPublishingEnabled(isEnabled: boolean): void {
    this.publishingEnabled = isEnabled
    if (!this.isLate) {
      // What did not fit into the last message is not sent before the next cycle (§5.14.1.2, row 19).
      this.publishQueue.stopWaiting(this)
    }
  }

  /** To be called for every sign of the client that concerns this Subscription (Part 4 §5.14.1.1). */
  resetLifetime(): void {
    this.lifetimeCounter = 0
  }

  /**
   * Stops the publishing timer. Idempotent.
   *
   * Leaves the Publish requests to the other Subscriptions of the Session. `SubscriptionManager`
   * answers them once the last Subscription is removed.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopTimer()
    this.publishQueue.stopWaiting(this)
  }

  // ── Monitored item management ──────────────────────────────────────────

  /** Adds a new monitored item and returns the assigned monitoredItemId. */
  addMonitoredItem(item: Omit<MonitoredItemArgs, 'monitoredItemId'>): MonitoredItem {
    const id = this.nextMonitoredItemId++
    const mi = new MonitoredItem(
      id,
      item.nodeId,
      item.attributeId,
      item.clientHandle,
      this.revisedPublishingInterval,
      item.queueSize,
      item.monitoringMode,
      item.indexRange,
      item.detector,
    )
    this.monitoredItems.set(id, mi)
    // Sample once immediately so the first publish always carries the initial value.
    mi.sample(this.addressSpace)
    return mi
  }

  /** Adds a monitored item that reports Events, and returns it with the assigned monitoredItemId. */
  addEventMonitoredItem(args: EventMonitoredItemArgs): EventMonitoredItem {
    const item = new EventMonitoredItem(this.nextMonitoredItemId++, args, this.addressSpace)
    this.monitoredItems.set(item.monitoredItemId, item)
    return item
  }

  /** All monitored items that report Events. */
  getEventMonitoredItems(): EventMonitoredItem[] {
    return [...this.monitoredItems.values()].filter(item => item instanceof EventMonitoredItem)
  }

  /** Offers an Event to all monitored items that report Events. It is sent with the next publishing tick. */
  dispatchEvent(event: ServerEvent): void {
    for (const item of this.getEventMonitoredItems()) {
      item.offer(event)
    }
  }

  /** Removes monitored items by id. Returns a StatusCode per requested id. */
  deleteMonitoredItems(ids: number[]): StatusCode[] {
    return ids.map(id => {
      if (this.monitoredItems.delete(id)) {
        return StatusCode.Good
      }
      return StatusCode.BadMonitoredItemIdInvalid
    })
  }

  /** Returns the monitored item with the given id, if it belongs to this subscription. */
  getMonitoredItem(monitoredItemId: number): MonitoredItem | EventMonitoredItem | undefined {
    return this.monitoredItems.get(monitoredItemId)
  }

  /** Revises the queue size and the filter of an existing monitored item (`ModifyMonitoredItems`, Part 4 §5.13.3). */
  modifyMonitoredItem(monitoredItemId: number, queueSize: number, detector?: DataChangeDetector): StatusCode {
    const mi = this.monitoredItems.get(monitoredItemId)
    if (!(mi instanceof MonitoredItem)) return StatusCode.BadMonitoredItemIdInvalid
    mi.modify(queueSize, detector)
    return StatusCode.Good
  }

  /** Same as {@link modifyMonitoredItem}, for a monitored item that reports Events. */
  modifyEventMonitoredItem(
    monitoredItemId: number,
    evaluator: EventFilterEvaluator,
    discardOldest: boolean,
  ): StatusCode {
    const mi = this.monitoredItems.get(monitoredItemId)
    if (!(mi instanceof EventMonitoredItem)) return StatusCode.BadMonitoredItemIdInvalid
    mi.modify(evaluator, discardOldest)
    return StatusCode.Good
  }

  /** Sets the monitoring mode of existing monitored items (`SetMonitoringMode`, Part 4 §5.13.4). Returns a StatusCode per requested id. */
  setMonitoringMode(monitoredItemIds: number[], monitoringMode: MonitoringModeEnum): StatusCode[] {
    return monitoredItemIds.map(id => {
      const mi = this.monitoredItems.get(id)
      if (mi === undefined) return StatusCode.BadMonitoredItemIdInvalid
      mi.monitoringMode = monitoringMode
      return StatusCode.Good
    })
  }

  /**
   * Marks every MonitoredItem of this subscription observing the `Value`
   * attribute of `nodeId` so their next reported DataValue carries the
   * `SemanticsChanged` StatusCode bit (Base Info SemanticChange Bit CU).
   */
  notifySemanticChange(nodeId: NodeId): void {
    for (const mi of this.monitoredItems.values()) {
      if (mi instanceof MonitoredItem && mi.attributeId === AttributeId.Value && mi.nodeId.toString() === nodeId.toString()) {
        mi.markSemanticsChanged()
      }
    }
  }

  /** Yields `{ samplingInterval, monitoringMode }` for every monitored item that is sampled, for `SamplingIntervalDiagnosticsArray` aggregation. */
  *monitoredItemDiagnostics(): IterableIterator<{ samplingInterval: number; monitoringMode: MonitoringModeEnum }> {
    for (const mi of this.monitoredItems.values()) {
      if (mi instanceof MonitoredItem) {
        yield { samplingInterval: mi.revisedSamplingInterval, monitoringMode: mi.monitoringMode }
      }
    }
  }

  /** Number of monitored items currently attached to this subscription. */
  get monitoredItemCount(): number {
    return this.monitoredItems.size
  }

  // ── Publish request handling ──────────────────────────────────────────

  /**
   * Sends the next message in response to `request`, and more of them if there are more Notifications
   * than fit into one, as long as there are requests (Part 4 §5.14.1.4, ReturnNotifications).
   */
  publish(request: PendingPublishRequest): void {
    this.isLate = false
    let next: PendingPublishRequest | undefined = request
    while (next !== undefined) {
      answer(next, this.createNextMessage())
      if (!this.hasPendingNotifications()) return
      next = this.publishQueue.take()
    }
    this.publishQueue.wait(this)
  }

  /** Forgets a NotificationMessage that the client has received. */
  acknowledge(sequenceNumber: number): StatusCode {
    const index = this.retained.findIndex(message => message.sequenceNumber === sequenceNumber)
    if (index < 0) return StatusCode.BadSequenceNumberUnknown
    this.retained.splice(index, 1)
    return StatusCode.Good
  }

  /**
   * Returns the retained NotificationMessage matching `sequenceNumber`, or
   * `undefined` if it is no longer available (already acknowledged, never
   * sent, or evicted from the retransmission queue). Part 4 §5.14.6.
   */
  republish(sequenceNumber: number): NotificationMessage | undefined {
    return this.retained.find(m => m.sequenceNumber === sequenceNumber)
  }

  // ── Publishing tick (the heart of the subscription) ───────────────────

  private onPublishingTick(): void {
    if (this.disposed) return

    for (const mi of this.monitoredItems.values()) {
      if (mi instanceof MonitoredItem) mi.sample(this.addressSpace)
    }

    this.lifetimeCounter = this.publishQueue.hasRequest() ? 0 : this.lifetimeCounter + 1
    if (this.lifetimeCounter >= this.revisedLifetimeCount) {
      this.expire()
      return
    }

    this.keepAliveCounter += 1
    const isMessageDue =
      this.hasPendingNotifications() ||
      !this.hasSentMessage ||
      this.keepAliveCounter >= this.revisedMaxKeepAliveCount
    if (!isMessageDue || this.isLate) return

    const request = this.publishQueue.take()
    if (request === undefined) {
      this.isLate = true
      this.publishQueue.wait(this)
    } else {
      this.publish(request)
    }
  }

  /** Ends the Subscription because the client seems to be gone, but tells it in case it is not. */
  private expire(): void {
    this.logger.warn(`Subscription ${this.subscriptionId} lifetime expired`)
    this.publishQueue.sendStatusChange(this.createStatusChange(StatusCode.BadTimeout))
    this.onExpired(this.subscriptionId)
  }

  // ── Response construction helpers ─────────────────────────────────────

  private hasPendingNotifications(): boolean {
    if (!this.publishingEnabled) return false
    for (const mi of this.monitoredItems.values()) {
      if (mi.hasPendingNotifications()) return true
    }
    return false
  }

  /** Creates a NotificationMessage, or a keep-alive if there is nothing to report. */
  private createNextMessage(): PublishResponse {
    this.hasSentMessage = true
    this.keepAliveCounter = 0
    this.resetLifetime()
    const message = this.hasPendingNotifications()
      ? this.createNotificationMessage()
      : this.createMessage(this.nextSequenceNumber, []) // Does not use up the number (Part 4 §5.14.1.1).
    this.logger.debug(
      `Sending message ${message.sequenceNumber} of subscription ${this.subscriptionId}`,
    )
    return this.buildPublishResponse(message)
  }

  private createNotificationMessage(): NotificationMessage {
    const changes: MonitoredItemNotification[] = []
    const events: EventFieldList[] = []
    let remaining = this.maxNotificationsPerPublish
    for (const mi of this.monitoredItems.values()) {
      // What does not fit stays queued for the next NotificationMessage.
      if (mi instanceof EventMonitoredItem) {
        const taken = mi.takeNotifications(remaining)
        events.push(...taken)
        remaining -= taken.length
      } else {
        const taken = mi.drainNotifications(remaining)
        changes.push(...taken)
        remaining -= taken.length
      }
    }

    const message = this.createMessage(this.takeSequenceNumber(), makeNotificationData(changes, events))
    this.retained.push(message)
    if (this.retained.length > RETAINED_MESSAGES_PER_REQUEST * this.publishQueue.capacity) {
      this.retained.shift()
    }
    return message
  }

  private createMessage(sequenceNumber: number, notificationData: ExtensionObject[]): NotificationMessage {
    const message = new NotificationMessage()
    message.sequenceNumber = sequenceNumber
    message.publishTime = new Date()
    message.notificationData = notificationData
    return message
  }

  private takeSequenceNumber(): number {
    const sequenceNumber = this.nextSequenceNumber
    // 0 is never used (Part 4 §5.14.1.1).
    this.nextSequenceNumber = sequenceNumber === MAX_SEQUENCE_NUMBER ? 1 : sequenceNumber + 1
    return sequenceNumber
  }

  private buildPublishResponse(message: NotificationMessage): PublishResponse {
    const response = new PublishResponse()
    response.responseHeader = makeResponseHeader(0)
    response.subscriptionId = this.subscriptionId
    response.availableSequenceNumbers = this.retained.map(m => m.sequenceNumber)
    response.moreNotifications = this.hasPendingNotifications()
    response.notificationMessage = message
    response.results = []
    response.diagnosticInfos = []
    return response
  }

  private createStatusChange(status: StatusCode): PublishResponse {
    const notification = new StatusChangeNotification()
    notification.status = status
    notification.diagnosticInfo = new DiagnosticInfo()
    return this.buildPublishResponse(
      this.createMessage(this.takeSequenceNumber(), [ExtensionObject.newBinary(notification)]),
    )
  }
}

/** Wraps notifications in a structure per kind, and leaves out a kind that has none. */
function makeNotificationData(changes: MonitoredItemNotification[], events: EventFieldList[]): ExtensionObject[] {
  const notificationData: ExtensionObject[] = []
  if (changes.length > 0) {
    const dataChangeNotification = new DataChangeNotification()
    dataChangeNotification.monitoredItems = changes
    dataChangeNotification.diagnosticInfos = []
    notificationData.push(ExtensionObject.newBinary(dataChangeNotification))
  }
  if (events.length > 0) {
    const eventNotificationList = new EventNotificationList()
    eventNotificationList.events = events
    notificationData.push(ExtensionObject.newBinary(eventNotificationList))
  }
  return notificationData
}

/** Parameters used to construct a new {@link MonitoredItem} via {@link Subscription.addMonitoredItem}. */
export type MonitoredItemArgs = {
  monitoredItemId: number
  nodeId: import('opcjs-base').NodeId
  attributeId: number
  clientHandle: number
  queueSize: number
  monitoringMode: import('opcjs-base').MonitoringModeEnum
  /** `IndexRange` (Part 4 §7.27) selecting a subset of the sampled value, or `undefined` for the whole value. */
  indexRange?: string
  /** Decides which samples are reported; every change of the value or its status by default. */
  detector?: DataChangeDetector
}

/** Result of {@link reviseSubscriptionParameters}. */
export type RevisedSubscriptionParameters = {
  publishingInterval: number
  maxKeepAliveCount: number
  lifetimeCount: number
}

/**
 * Revises the requested subscription parameters using simple but spec-compliant bounds
 * (Part 4 §5.14.2 — Server may revise any value the client requests).
 *
 * Rules:
 *  - A publishingInterval or maxKeepAliveCount of 0 requests the smallest one.
 *  - Clamp publishingInterval into [{@link MIN_PUBLISHING_INTERVAL_MS}, {@link MAX_PUBLISHING_INTERVAL_MS}].
 *  - Clamp maxKeepAliveCount and lifetimeCount into safe positive bounds.
 *  - Ensure lifetimeCount >= 3 × maxKeepAliveCount (Part 4 §5.14.2.4).
 */
export function reviseSubscriptionParameters(args: {
  publishingInterval: number
  maxKeepAliveCount: number
  lifetimeCount: number
}): RevisedSubscriptionParameters {
  const publishingInterval = clamp(
    Number.isNaN(args.publishingInterval) ? MIN_PUBLISHING_INTERVAL_MS : args.publishingInterval,
    MIN_PUBLISHING_INTERVAL_MS, // todo: should be passed by configuration
    MAX_PUBLISHING_INTERVAL_MS,
  )
  const maxKeepAliveCount = clamp(args.maxKeepAliveCount, MIN_KEEP_ALIVE_COUNT, MAX_KEEP_ALIVE_COUNT)
  const minLifetime = 3 * maxKeepAliveCount
  const lifetimeCount = clamp(
    Math.max(args.lifetimeCount, minLifetime),
    Math.max(MIN_LIFETIME_COUNT, minLifetime),
    MAX_LIFETIME_COUNT,
  )
  return { publishingInterval, maxKeepAliveCount, lifetimeCount }
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}
