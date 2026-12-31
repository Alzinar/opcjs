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
  PermissionFlags,
  PublishResponse,
  StatusChangeNotification,
  StatusCode,
  SubscriptionDiagnosticsDataType,
  getLogger,
} from 'opcjs-base'

import { AttributeId } from '../addressSpace/node.js'
import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { SubscriptionCounters } from '../diagnostics/subscriptionCounters.js'
import type { ServerEvent } from '../events/serverEvent.js'
import { checkAccess, readAs } from '../security/accessControl.js'
import { makeResponseHeader } from '../services/responseHeader.js'
import type { Session } from '../sessions/session.js'
import { EventMonitoredItem, type EventMonitoredItemArgs } from './eventMonitoredItem.js'
import { MonitoredItem, type MonitoredItemArgs, type MonitoredItemSettings } from './monitoredItem.js'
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
 * What a Subscription has to know about its Session. It outlives the Session, so that another one of
 * the same client can take it over.
 */
export type SubscriptionOwner = Pick<
  Session,
  'sessionId' | 'authenticationToken' | 'userName' | 'roles' | 'clientApplicationUri' | 'security'
>

/**
 * Server-side state for a single OPC UA Subscription.
 *
 * Implements the state table of Part 4 §5.14.1.2. In every publishing cycle, it sends a message if
 *  - there are Notifications, unless publishing is disabled,
 *  - it is the first cycle, so that the client knows that the Subscription works, or
 *  - nothing was sent for `maxKeepAliveCount` cycles.
 *
 * Messages are responses to the Publish requests of the Session ({@link PublishRequestQueue}). If there
 * is none, the Subscription is late and answers the next one at once. After `lifetimeCount` cycles
 * without any request or other sign of the client, it ends.
 *
 * Monitored items whose sampling interval is the publishing interval are sampled right before the
 * message is created. There is one timer for each of the other sampling intervals.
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
  /** Whether the last publishing cycle was in the state KEEPALIVE: there was nothing to send. */
  private isIdle = false
  /** Whether a message is due, but there was no Publish request for it. */
  private isLate = false
  /**
   * Triggering links: IDs of the items to report, by the ID of their triggering item (§5.13.1.6). Their
   * queues are released when a notification of the triggering item is queued.
   */
  private readonly links = new Map<number, Set<number>>()
  /** Next NotificationMessage sequence number to assign (starts at 1, Part 4 §7.32). */
  private nextSequenceNumber = 1
  /** Next monitored-item ID to assign within this subscription. */
  private nextMonitoredItemId = 1
  /** True once `dispose()` has been called. */
  private disposed = false
  /** Active publishing timer handle. */
  private timer?: ReturnType<typeof setInterval>
  /** Active timers of the sampling intervals other than the publishing interval. */
  private readonly samplingTimers = new Map<number, ReturnType<typeof setInterval>>()

  constructor(
    public readonly subscriptionId: number,
    /** Session that the Subscription belongs to, or belonged to if it has ended. */
    private currentOwner: SubscriptionOwner,
    /** Revised publishingInterval (ms). Mutable — {@link modify} may re-arm the timer. */
    public revisedPublishingInterval: number,
    public revisedMaxKeepAliveCount: number,
    public revisedLifetimeCount: number,
    public maxNotificationsPerPublish: number,
    private publishingEnabled: boolean,
    public priority: number,
    /** Publish requests of the Session, shared with its other Subscriptions. */
    private publishQueue: PublishRequestQueue,
    private readonly addressSpace: IAddressSpace,
    /** Invoked when the subscription lifetime expires; the manager removes us. */
    private readonly onExpired: (subscriptionId: number) => void,
    /** For the diagnostics. */
    readonly counters = new SubscriptionCounters(),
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
    this.timer = startTimer(() => this.onPublishingTick(), this.revisedPublishingInterval)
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
    this.counters.add('modifyCount')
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
    // The sampling intervals stay the same (§7.21).
    for (const item of this.monitoredItems.values()) {
      this.ensureSamplingTimer(item)
    }
    this.logger.debug(
      `Subscription ${this.subscriptionId} modified (publishingInterval=${revised.publishingInterval}ms)`,
    )
  }

  /** Enables or disables NotificationMessages. The items are sampled and keep-alives are sent in any case. */
  setPublishingEnabled(isEnabled: boolean): void {
    if (isEnabled !== this.publishingEnabled) {
      this.counters.add(isEnabled ? 'enableCount' : 'disableCount')
    }
    this.publishingEnabled = isEnabled
    if (!this.isLate) {
      // What did not fit into the last message is not sent before the next cycle (§5.14.1.2, row 19).
      this.publishQueue.stopWaiting(this)
    }
  }

  /** Session that the Subscription belongs to, or belonged to if it has ended. */
  get owner(): SubscriptionOwner {
    return this.currentOwner
  }

  /** authenticationToken of {@link owner}. */
  get ownerAuthToken(): string {
    return this.currentOwner.authenticationToken.toString()
  }

  /** Sequence numbers of the messages that the client can request again. */
  get availableSequenceNumbers(): number[] {
    return this.retained.map(message => message.sequenceNumber)
  }

  /**
   * Continues in another Session (`TransferSubscriptions`, Part 4 §5.14.7). Whatever is due is sent
   * with the next publishing cycle.
   *
   * @param publishQueue - Publish requests of that Session.
   */
  transferTo(owner: SubscriptionOwner, publishQueue: PublishRequestQueue): void {
    this.publishQueue.stopWaiting(this)
    this.currentOwner = owner
    this.publishQueue = publishQueue
    this.isLate = false
    this.resetLifetime()
  }

  /** Creates the message that tells the previous Session that the Subscription was transferred. */
  createTransferNotice(): PublishResponse {
    // The number is not used up, as the client that continues must not miss a message.
    const response = this.createStatusChange(StatusCode.GoodSubscriptionTransferred, this.nextSequenceNumber)
    response.availableSequenceNumbers = []
    response.moreNotifications = false
    return response
  }

  /** Reports the last value of all items that would not report one anyway. */
  repeatLastValues(): void {
    for (const item of this.monitoredItems.values()) {
      if (item instanceof MonitoredItem) item.repeatLastValue()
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
    this.samplingTimers.forEach(timer => clearInterval(timer))
    this.samplingTimers.clear()
    this.publishQueue.stopWaiting(this)
  }

  // ── Monitored item management ──────────────────────────────────────────

  /** Adds a monitored item that samples an Attribute, and returns it with the assigned monitoredItemId. */
  addMonitoredItem(args: MonitoredItemArgs): MonitoredItem {
    const item = new MonitoredItem(this.nextMonitoredItemId++, args, {
      read: (nodeId, attributeId) => readAs(this.addressSpace, this.currentOwner, nodeId, attributeId),
    }, () => this.counters.add('monitoringQueueOverflowCount'))
    this.monitoredItems.set(item.monitoredItemId, item)
    // The first sample is reported as soon as possible (§5.13.1.3).
    item.sample()
    this.ensureSamplingTimer(item)
    return item
  }

  /** Adds a monitored item that reports Events, and returns it with the assigned monitoredItemId. */
  addEventMonitoredItem(args: EventMonitoredItemArgs): EventMonitoredItem {
    const item = new EventMonitoredItem(
      this.nextMonitoredItemId++, args, this.addressSpace, event => this.canReceive(event),
      () => this.counters.add('eventQueueOverflowCount'),
    )
    this.monitoredItems.set(item.monitoredItemId, item)
    return item
  }

  private canReceive({ eventType, sourceNode }: ServerEvent): boolean {
    return [eventType, sourceNode].every(nodeId =>
      checkAccess(this.addressSpace, this.currentOwner, nodeId, PermissionFlags.ReceiveEvents) === StatusCode.Good)
  }

  /** All monitored items that report Events. */
  getEventMonitoredItems(): EventMonitoredItem[] {
    return [...this.monitoredItems.values()].filter(item => item instanceof EventMonitoredItem)
  }

  /** Offers an Event to all monitored items that report Events. It is sent with the next publishing tick. */
  dispatchEvent(event: ServerEvent): void {
    const queued = this.getEventMonitoredItems().filter(item => item.offer(event))
    this.triggerLinkedItems(queued)
  }

  /** Removes monitored items by id. Returns a StatusCode per requested id. */
  deleteMonitoredItems(ids: number[]): StatusCode[] {
    return ids.map(id => {
      if (!this.monitoredItems.delete(id)) {
        return StatusCode.BadMonitoredItemIdInvalid
      }
      this.links.delete(id)
      this.links.forEach(linkedIds => linkedIds.delete(id))
      return StatusCode.Good
    })
  }

  /** Returns the monitored item with the given id, if it belongs to this subscription. */
  getMonitoredItem(monitoredItemId: number): MonitoredItem | EventMonitoredItem | undefined {
    return this.monitoredItems.get(monitoredItemId)
  }

  /** Replaces the settings of a monitored item that samples an Attribute (`ModifyMonitoredItems`, Part 4 §5.13.3). */
  modifyMonitoredItem(item: MonitoredItem, settings: MonitoredItemSettings): void {
    item.modify(settings)
    this.ensureSamplingTimer(item)
  }

  /** Sets the monitoring mode of existing monitored items (`SetMonitoringMode`, Part 4 §5.13.4). Returns a StatusCode per requested id. */
  setMonitoringMode(monitoredItemIds: number[], monitoringMode: MonitoringModeEnum): StatusCode[] {
    const enabledItems: MonitoredItem[] = []
    const results = monitoredItemIds.map(id => {
      const mi = this.monitoredItems.get(id)
      if (mi === undefined) return StatusCode.BadMonitoredItemIdInvalid
      const isEnabled = mi.monitoringMode === MonitoringModeEnum.Disabled && monitoringMode !== MonitoringModeEnum.Disabled
      mi.monitoringMode = monitoringMode
      if (isEnabled && mi instanceof MonitoredItem) enabledItems.push(mi)
      return StatusCode.Good
    })
    // The first sample is reported as soon as possible (§5.13.1.3).
    this.sampleItems(enabledItems)
    enabledItems.forEach(item => this.ensureSamplingTimer(item))
    return results
  }

  /**
   * Removes and adds triggering links (`SetTriggering`, Part 4 §5.13.5).
   *
   * @param triggeringItemId - ID of an existing item.
   * @returns A StatusCode per requested link.
   */
  setTriggering(
    triggeringItemId: number,
    linksToAdd: number[],
    linksToRemove: number[],
  ): { addResults: StatusCode[]; removeResults: StatusCode[] } {
    const linkedIds = this.links.get(triggeringItemId) ?? new Set<number>()
    this.links.set(triggeringItemId, linkedIds)
    const removeResults = linksToRemove.map(id =>
      linkedIds.delete(id) ? StatusCode.Good : StatusCode.BadMonitoredItemIdInvalid,
    )
    const addResults = linksToAdd.map(id => {
      if (!this.monitoredItems.has(id)) return StatusCode.BadMonitoredItemIdInvalid
      linkedIds.add(id)
      return StatusCode.Good
    })
    return { addResults, removeResults }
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

  /** Returns the current state and the counters (OPC UA Part 5 §12.15). */
  getDiagnostics(): SubscriptionDiagnosticsDataType {
    const { counters } = this
    const items = [...this.monitoredItems.values()]
    const dataChangeNotificationsCount = counters.get('dataChangeNotificationsCount')
    const eventNotificationsCount = counters.get('eventNotificationsCount')
    return Object.assign(new SubscriptionDiagnosticsDataType(), {
      sessionId: this.currentOwner.sessionId,
      subscriptionId: this.subscriptionId,
      priority: this.priority,
      publishingInterval: this.revisedPublishingInterval,
      maxKeepAliveCount: this.revisedMaxKeepAliveCount,
      maxLifetimeCount: this.revisedLifetimeCount,
      maxNotificationsPerPublish: this.maxNotificationsPerPublish,
      publishingEnabled: this.publishingEnabled,
      modifyCount: counters.get('modifyCount'),
      enableCount: counters.get('enableCount'),
      disableCount: counters.get('disableCount'),
      republishRequestCount: counters.get('republishRequestCount'),
      // A Republish request always asks for one message.
      republishMessageRequestCount: counters.get('republishRequestCount'),
      republishMessageCount: counters.get('republishMessageCount'),
      transferRequestCount: counters.get('transferRequestCount'),
      transferredToAltClientCount: counters.get('transferredToAltClientCount'),
      transferredToSameClientCount: counters.get('transferredToSameClientCount'),
      publishRequestCount: counters.get('publishRequestCount'),
      dataChangeNotificationsCount,
      eventNotificationsCount,
      notificationsCount: dataChangeNotificationsCount + eventNotificationsCount,
      latePublishRequestCount: counters.get('latePublishRequestCount'),
      currentKeepAliveCount: counters.get('currentKeepAliveCount'),
      currentLifetimeCount: this.lifetimeCounter,
      unacknowledgedMessageCount: this.retained.length,
      discardedMessageCount: counters.get('discardedMessageCount'),
      monitoredItemCount: items.length,
      disabledMonitoredItemCount: items.filter(item => item.monitoringMode === MonitoringModeEnum.Disabled).length,
      monitoringQueueOverflowCount: counters.get('monitoringQueueOverflowCount'),
      nextSequenceNumber: this.nextSequenceNumber,
      eventQueueOverflowCount: counters.get('eventQueueOverflowCount'),
    })
  }

  // ── Sampling ───────────────────────────────────────────────────────────

  /** Starts the timer for the sampling interval of an item if it is needed. It ends on its own. */
  private ensureSamplingTimer(item: MonitoredItem | EventMonitoredItem): void {
    const interval = item.revisedSamplingInterval
    if (
      item instanceof MonitoredItem &&
      this.needsSamplingTimer(interval) &&
      item.monitoringMode !== MonitoringModeEnum.Disabled &&
      !this.samplingTimers.has(interval)
    ) {
      this.samplingTimers.set(interval, startTimer(() => this.onSamplingTick(interval), interval))
    }
  }

  private needsSamplingTimer(interval: number): boolean {
    return !this.disposed && interval !== this.revisedPublishingInterval
  }

  private onSamplingTick(interval: number): void {
    const items = this.getEnabledItems(interval)
    if (items.length === 0 || !this.needsSamplingTimer(interval)) {
      clearInterval(this.samplingTimers.get(interval))
      this.samplingTimers.delete(interval)
      return
    }
    this.sampleItems(items)
  }

  private getEnabledItems(samplingInterval: number): MonitoredItem[] {
    return [...this.monitoredItems.values()].filter(
      (item): item is MonitoredItem =>
        item instanceof MonitoredItem &&
        item.revisedSamplingInterval === samplingInterval &&
        item.monitoringMode !== MonitoringModeEnum.Disabled,
    )
  }

  private sampleItems(items: MonitoredItem[]): void {
    // All of them are sampled first, so that linked items report values of the same time.
    this.triggerLinkedItems(items.filter(item => item.sample()))
  }

  /** Reports the queued notifications of all items that are linked to one of the triggering items. */
  private triggerLinkedItems(triggeringItems: readonly { readonly monitoredItemId: number }[]): void {
    for (const { monitoredItemId } of triggeringItems) {
      this.links.get(monitoredItemId)?.forEach(id => this.monitoredItems.get(id)?.release())
    }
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
      this.counters.add('publishRequestCount')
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
    const message = this.retained.find(m => m.sequenceNumber === sequenceNumber)
    this.counters.add('republishRequestCount')
    this.counters.add('republishMessageCount', Number(message !== undefined))
    return message
  }

  // ── Publishing tick (the heart of the subscription) ───────────────────

  private onPublishingTick(): void {
    if (this.disposed) return

    this.sampleItems(this.getEnabledItems(this.revisedPublishingInterval))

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
    if (!isMessageDue && !this.isIdle) {
      this.isIdle = true
      // Despite its name, it counts how often this state was entered (OPC UA Part 5 §12.15).
      this.counters.add('currentKeepAliveCount')
    }
    if (!isMessageDue || this.isLate) return

    const request = this.publishQueue.take()
    if (request === undefined) {
      this.isLate = true
      this.counters.add('latePublishRequestCount')
      this.publishQueue.wait(this)
    } else {
      this.publish(request)
    }
  }

  /** Ends the Subscription because the client seems to be gone, but tells it in case it is not. */
  private expire(): void {
    this.logger.warn(`Subscription ${this.subscriptionId} lifetime expired`)
    this.publishQueue.sendStatusChange(this.createStatusChange(StatusCode.BadTimeout, this.takeSequenceNumber()))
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
        const taken = mi.takeNotifications(remaining)
        changes.push(...taken)
        remaining -= taken.length
      }
    }

    this.isIdle = false
    this.counters.add('dataChangeNotificationsCount', changes.length)
    this.counters.add('eventNotificationsCount', events.length)
    const message = this.createMessage(this.takeSequenceNumber(), makeNotificationData(changes, events))
    this.retained.push(message)
    if (this.retained.length > RETAINED_MESSAGES_PER_REQUEST * this.publishQueue.capacity) {
      this.retained.shift()
      this.counters.add('discardedMessageCount')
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
    response.availableSequenceNumbers = this.availableSequenceNumbers
    response.moreNotifications = this.hasPendingNotifications()
    response.notificationMessage = message
    response.results = []
    response.diagnosticInfos = []
    return response
  }

  private createStatusChange(status: StatusCode, sequenceNumber: number): PublishResponse {
    const notification = new StatusChangeNotification()
    notification.status = status
    notification.diagnosticInfo = new DiagnosticInfo()
    return this.buildPublishResponse(
      this.createMessage(sequenceNumber, [ExtensionObject.newBinary(notification)]),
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

/** Starts a timer that does not keep the process running on its own. */
function startTimer(callback: () => void, intervalMs: number): ReturnType<typeof setInterval> {
  const timer = setInterval(callback, intervalMs)
  timer.unref?.()
  return timer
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
