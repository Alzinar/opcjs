/** Events in the life of a Subscription that are counted for its diagnostics (OPC UA Part 5 §12.15). */
export type SubscriptionCounter =
  | 'modifyCount'
  | 'enableCount'
  | 'disableCount'
  | 'republishRequestCount'
  | 'republishMessageCount'
  | 'transferRequestCount'
  | 'transferredToAltClientCount'
  | 'transferredToSameClientCount'
  | 'publishRequestCount'
  | 'dataChangeNotificationsCount'
  | 'eventNotificationsCount'
  | 'latePublishRequestCount'
  | 'currentKeepAliveCount'
  | 'discardedMessageCount'
  | 'monitoringQueueOverflowCount'
  | 'eventQueueOverflowCount'

/** Counts what happens to a Subscription while the server collects diagnostics. */
export class SubscriptionCounters {
  private readonly counts = new Map<SubscriptionCounter, number>()

  /** @param isEnabled - Whether the server collects diagnostics at the moment */
  constructor(private readonly isEnabled: () => boolean = () => false) {}

  add(counter: SubscriptionCounter, count = 1): void {
    if (this.isEnabled()) {
      this.counts.set(counter, this.get(counter) + count)
    }
  }

  get(counter: SubscriptionCounter): number {
    return this.counts.get(counter) ?? 0
  }

  reset(): void {
    this.counts.clear()
  }
}
