import { NodeId, StatusCode } from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { ObjectTypeIds } from '../addressSpace/wellKnownIds.js'
import { MethodError } from '../methods/methodError.js'
import type { Session } from '../sessions/session.js'
import type { EventMonitoredItem } from '../subscription/eventMonitoredItem.js'
import type { SubscriptionManager } from '../subscription/subscriptionManager.js'
import type { EventDescription } from './eventDescription.js'
import { createServerEvent, type ServerEvent } from './serverEvent.js'

const REFRESH_SEVERITY = 1

/**
 * Reports the state of all retained Conditions again, to one monitored item of a subscription or to all.
 *
 * @throws {MethodError} If the client may not refresh them, or there is nothing to refresh
 */
export type ConditionRefresh = (session: Session, subscriptionId: number, monitoredItemId?: number) => void

/** Passes Events to all subscriptions, and remembers those of the Conditions that clients can refresh. */
export class EventDispatcher {
  /** The last Event of every retained Condition, or branch of it. */
  private readonly retained = new Map<string, ServerEvent>()

  constructor(
    private readonly addressSpace: IAddressSpace,
    private readonly subscriptionManager: SubscriptionManager,
  ) {}

  /**
   * Raises an Event.
   *
   * @returns The `EventId`
   * @throws If the Event does not match its type
   */
  raise(description: EventDescription): Uint8Array {
    const event = createServerEvent(this.addressSpace, description)
    if (event.condition !== undefined) {
      const { conditionId, branchId, isRetained } = event.condition
      const key = JSON.stringify([conditionId.toString(), branchId?.toString()])
      // The Condition that changed last is refreshed last.
      this.retained.delete(key)
      if (isRetained) {
        this.retained.set(key, event)
      }
    }
    this.subscriptionManager.dispatchEvent(event)
    return event.eventId
  }

  /**
   * Executes `ConditionRefresh`, or `ConditionRefresh2` if there is a `monitoredItemId`.
   *
   * @see OPC UA Part 9 §5.5.7 and §5.5.8
   */
  readonly refreshConditions: ConditionRefresh = (session, subscriptionId, monitoredItemId) => {
    const items = this.findItems(session, subscriptionId, monitoredItemId)
    // All copies have the same EventId.
    const start = this.createRefreshEvent(ObjectTypeIds.RefreshStartEventType, 'Condition refresh started')
    const end = this.createRefreshEvent(ObjectTypeIds.RefreshEndEventType, 'Condition refresh finished')
    for (const item of items) {
      item.offerControlEvent(start)
      for (const event of this.retained.values()) {
        item.offer(event)
      }
      item.offerControlEvent(end)
    }
  }

  private findItems(session: Session, subscriptionId: number, monitoredItemId?: number): EventMonitoredItem[] {
    const subscription = this.subscriptionManager.get(subscriptionId)
    if (subscription === undefined) {
      throw new MethodError(`Unknown subscription ${subscriptionId}`, StatusCode.BadSubscriptionIdInvalid)
    }
    if (subscription.ownerAuthToken !== session.authenticationToken.toString()) {
      throw new MethodError(
        `Subscription ${subscriptionId} belongs to another session`,
        StatusCode.BadUserAccessDenied,
      )
    }
    const items = subscription.getEventMonitoredItems()
    if (monitoredItemId === undefined) {
      if (items.length === 0) {
        throw new MethodError(`Subscription ${subscriptionId} has no event items`, StatusCode.BadNothingToDo)
      }
      return items
    }
    const item = items.find(candidate => candidate.monitoredItemId === monitoredItemId)
    if (item === undefined) {
      throw new MethodError(`Unknown event item ${monitoredItemId}`, StatusCode.BadMonitoredItemIdInvalid)
    }
    return [item]
  }

  private createRefreshEvent(eventType: number, message: string): ServerEvent {
    return createServerEvent(this.addressSpace, {
      eventType: NodeId.newNumeric(0, eventType),
      message,
      severity: REFRESH_SEVERITY,
    })
  }
}
