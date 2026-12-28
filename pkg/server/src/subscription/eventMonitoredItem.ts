import { EventFieldList, MonitoringModeEnum, NodeId } from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { AttributeId } from '../addressSpace/node.js'
import { ObjectTypeIds } from '../addressSpace/wellKnownIds.js'
import type { EventFilterEvaluator } from '../events/eventFilterEvaluator.js'
import { isNotifierOf } from '../events/eventNotifier.js'
import { createServerEvent, type ServerEvent } from '../events/serverEvent.js'

/**
 * Number of Events that every event monitored item can hold. Clients cannot change it: the server is
 * responsible for the buffer of Events (OPC UA Part 4 §5.13.1.5).
 */
export const EVENT_QUEUE_SIZE = 1000

const OVERFLOW_SEVERITY = 500

type QueuedEvent = { readonly notification: EventFieldList; readonly isCondition: boolean }

/** Parameters used to construct an {@link EventMonitoredItem}. */
export type EventMonitoredItemArgs = {
  /** The Object or View whose Events are reported. */
  readonly nodeId: NodeId
  readonly clientHandle: number
  readonly monitoringMode: MonitoringModeEnum
  readonly evaluator: EventFilterEvaluator
  /** Whether the oldest Event is lost if the queue is full, instead of the newest one in it. */
  readonly discardOldest: boolean
}

/**
 * Monitored item that reports the Events of a notifier, belonging to a {@link Subscription}.
 *
 * @see OPC UA Part 4 §5.13 Monitored Items Service Set
 */
export class EventMonitoredItem {
  readonly attributeId = AttributeId.EventNotifier
  /** Events are not sampled. */
  readonly revisedSamplingInterval = 0
  readonly revisedQueueSize = EVENT_QUEUE_SIZE
  readonly nodeId: NodeId
  readonly clientHandle: number
  private readonly queue: QueuedEvent[] = []
  /** Tells the client that Events were lost; held in addition to the queue. */
  private overflowNotification?: EventFieldList
  /** Whether a lost Event belonged to a Condition, so that the client has to refresh them. */
  private hasLostCondition = false
  private mode: MonitoringModeEnum
  private evaluator: EventFilterEvaluator
  private discardOldest: boolean

  constructor(
    public readonly monitoredItemId: number,
    args: EventMonitoredItemArgs,
    private readonly addressSpace: IAddressSpace,
  ) {
    this.nodeId = args.nodeId
    this.clientHandle = args.clientHandle
    this.mode = args.monitoringMode
    this.evaluator = args.evaluator
    this.discardOldest = args.discardOldest
  }

  get monitoringMode(): MonitoringModeEnum {
    return this.mode
  }

  /** `Disabled` also discards all queued Events. */
  set monitoringMode(mode: MonitoringModeEnum) {
    this.mode = mode
    if (mode === MonitoringModeEnum.Disabled) {
      this.queue.length = 0
      this.overflowNotification = undefined
      this.hasLostCondition = false
    }
  }

  /** Replaces the filter. Events that are already queued are not filtered again. */
  modify(evaluator: EventFilterEvaluator, discardOldest: boolean): void {
    this.evaluator = evaluator
    this.discardOldest = discardOldest
  }

  /** Queues an Event if it comes from the monitored notifier and passes the filter. */
  offer(event: ServerEvent): void {
    if (
      this.mode !== MonitoringModeEnum.Disabled &&
      isNotifierOf(this.addressSpace, this.nodeId, event.sourceNode) &&
      this.evaluator.matches(event)
    ) {
      this.enqueue(event)
    }
  }

  /** Queues an Event that informs the client about the subscription itself, whatever the filter is. */
  offerControlEvent(event: ServerEvent): void {
    if (this.mode !== MonitoringModeEnum.Disabled) {
      this.enqueue(event)
    }
  }

  /** Whether there are Events to report. */
  hasPendingNotifications(): boolean {
    return (
      this.mode === MonitoringModeEnum.Reporting && (this.queue.length > 0 || this.overflowNotification !== undefined)
    )
  }

  /** Removes up to `maxCount` Events from the queue, and returns them in the order for the client. */
  takeNotifications(maxCount: number): EventFieldList[] {
    if (this.mode !== MonitoringModeEnum.Reporting || maxCount <= 0) {
      return []
    }
    const notifications: EventFieldList[] = []
    if (this.discardOldest) {
      this.takeOverflow(notifications)
    }
    const queued = this.queue.splice(0, maxCount - notifications.length)
    notifications.push(...queued.map(({ notification }) => notification))
    if (this.queue.length === 0 && notifications.length < maxCount) {
      this.takeOverflow(notifications)
    }
    this.requestRefreshIfNeeded()
    return notifications
  }

  private takeOverflow(notifications: EventFieldList[]): void {
    if (this.overflowNotification !== undefined) {
      notifications.push(this.overflowNotification)
      this.overflowNotification = undefined
    }
  }

  private enqueue(event: ServerEvent): void {
    if (this.queue.length >= EVENT_QUEUE_SIZE) {
      const lost = this.discardOldest ? this.queue.shift() : this.queue.pop()
      this.hasLostCondition ||= lost?.isCondition === true
      this.overflowNotification ??= this.makeNotification(
        createServerEvent(this.addressSpace, {
          eventType: NodeId.newNumeric(0, ObjectTypeIds.EventQueueOverflowEventType),
          message: 'Events were lost because the queue is full',
          severity: OVERFLOW_SEVERITY,
        }),
      )
    }
    this.queue.push({ notification: this.makeNotification(event), isCondition: event.condition !== undefined })
  }

  /**
   * The client only knows the state of all Conditions again after a refresh. It is asked for one when the
   * overflow is over (OPC UA Part 9 §5.11.4).
   */
  private requestRefreshIfNeeded(): void {
    if (this.hasLostCondition && this.overflowNotification === undefined && this.queue.length < EVENT_QUEUE_SIZE) {
      this.hasLostCondition = false
      this.enqueue(
        createServerEvent(this.addressSpace, {
          eventType: NodeId.newNumeric(0, ObjectTypeIds.RefreshRequiredEventType),
          message: 'Events of Conditions were lost; a refresh is required',
          severity: OVERFLOW_SEVERITY,
        }),
      )
    }
  }

  private makeNotification(event: ServerEvent): EventFieldList {
    const notification = new EventFieldList()
    notification.clientHandle = this.clientHandle
    notification.eventFields = this.evaluator.selectFields(event)
    return notification
  }
}
