import { EventFieldList, MonitoringModeEnum, NodeId, type Variant } from 'opcjs-base'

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

type QueuedEvent = { readonly eventFields: Variant[]; readonly isCondition: boolean }

/** Parameters of an {@link EventMonitoredItem} that ModifyMonitoredItems replaces. */
export type EventMonitoredItemSettings = {
  /** Identifies the item in the notifications for the client. */
  readonly clientHandle: number
  readonly evaluator: EventFilterEvaluator
  /** Whether the oldest Event is lost if the queue is full, instead of the newest one in it. */
  readonly discardOldest: boolean
}

/** Parameters used to construct an {@link EventMonitoredItem}. */
export type EventMonitoredItemArgs = EventMonitoredItemSettings & {
  /** The Object or View whose Events are reported. */
  readonly nodeId: NodeId
  readonly monitoringMode: MonitoringModeEnum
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
  private clientHandle: number
  private readonly queue: QueuedEvent[] = []
  /** Number of Events at the start of the queue that are reported although the mode is `Sampling`. */
  private releasedCount = 0
  /** Tells the client that Events were lost; held in addition to the queue. */
  private overflowEvent?: Variant[]
  /** Whether a lost Event belonged to a Condition, so that the client has to refresh them. */
  private hasLostCondition = false
  private mode: MonitoringModeEnum
  private evaluator: EventFilterEvaluator
  private discardOldest: boolean

  constructor(
    public readonly monitoredItemId: number,
    args: EventMonitoredItemArgs,
    private readonly addressSpace: IAddressSpace,
    /** Whether the user, who may change, has the permission to receive the Event. */
    private readonly canReceive: (event: ServerEvent) => boolean = () => true,
    /** Called for each event that tells the client about lost ones. */
    private readonly onOverflow?: () => void,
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
    this.releasedCount = 0
    if (mode === MonitoringModeEnum.Disabled) {
      this.queue.length = 0
      this.overflowEvent = undefined
      this.hasLostCondition = false
    }
  }

  /** Replaces the settings. Events that are already queued are not filtered again. */
  modify({ clientHandle, evaluator, discardOldest }: EventMonitoredItemSettings): void {
    this.clientHandle = clientHandle
    this.evaluator = evaluator
    this.discardOldest = discardOldest
  }

  /**
   * Queues an Event if it comes from the monitored notifier and passes the filter.
   *
   * @returns Whether it was queued.
   */
  offer(event: ServerEvent): boolean {
    const isQueued =
      this.mode !== MonitoringModeEnum.Disabled &&
      isNotifierOf(this.addressSpace, this.nodeId, event.sourceNode) &&
      this.evaluator.matches(event) &&
      this.canReceive(event)
    if (isQueued) {
      this.enqueue(event)
    }
    return isQueued
  }

  /** Lets the Events in the queue be reported although the mode is `Sampling` (triggering, §5.13.1.6). */
  release(): void {
    this.releasedCount = this.queue.length
  }

  /** Queues an Event that informs the client about the subscription itself, whatever the filter is. */
  offerControlEvent(event: ServerEvent): void {
    if (this.mode !== MonitoringModeEnum.Disabled) {
      this.enqueue(event)
    }
  }

  /** Whether there are Events to report. */
  hasPendingNotifications(): boolean {
    return this.mode === MonitoringModeEnum.Reporting
      ? this.queue.length > 0 || this.overflowEvent !== undefined
      : this.releasedCount > 0
  }

  /** Removes up to `maxCount` Events from the queue, and returns them in the order for the client. */
  takeNotifications(maxCount: number): EventFieldList[] {
    if (!this.hasPendingNotifications() || maxCount <= 0) {
      return []
    }
    const taken: Variant[][] = []
    if (this.discardOldest) {
      this.takeOverflow(taken)
    }
    const reportableCount = this.mode === MonitoringModeEnum.Reporting ? this.queue.length : this.releasedCount
    const queued = this.queue.splice(0, Math.min(maxCount - taken.length, reportableCount))
    this.releasedCount = Math.max(0, this.releasedCount - queued.length)
    taken.push(...queued.map(({ eventFields }) => eventFields))
    if (this.queue.length === 0 && taken.length < maxCount) {
      this.takeOverflow(taken)
    }
    this.requestRefreshIfNeeded()
    return taken.map((eventFields) => {
      const notification = new EventFieldList()
      notification.clientHandle = this.clientHandle
      notification.eventFields = eventFields
      return notification
    })
  }

  private takeOverflow(taken: Variant[][]): void {
    if (this.overflowEvent !== undefined) {
      taken.push(this.overflowEvent)
      this.overflowEvent = undefined
    }
  }

  private enqueue(event: ServerEvent): void {
    if (this.queue.length >= EVENT_QUEUE_SIZE) {
      const lost = this.discardOldest ? this.queue.shift() : this.queue.pop()
      this.releasedCount = this.discardOldest
        ? Math.max(0, this.releasedCount - 1)
        : Math.min(this.releasedCount, this.queue.length)
      this.hasLostCondition ||= lost?.isCondition === true
      if (this.overflowEvent === undefined) {
        this.onOverflow?.()
      }
      this.overflowEvent ??= this.evaluator.selectFields(
        createServerEvent(this.addressSpace, {
          eventType: NodeId.newNumeric(0, ObjectTypeIds.EventQueueOverflowEventType),
          message: 'Events were lost because the queue is full',
          severity: OVERFLOW_SEVERITY,
        }),
      )
    }
    this.queue.push({ eventFields: this.evaluator.selectFields(event), isCondition: event.condition !== undefined })
  }

  /**
   * The client only knows the state of all Conditions again after a refresh. It is asked for one when the
   * overflow is over (OPC UA Part 9 §5.11.4).
   */
  private requestRefreshIfNeeded(): void {
    if (this.hasLostCondition && this.overflowEvent === undefined && this.queue.length < EVENT_QUEUE_SIZE) {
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
}
