import {
  AddNodesRequest,
  AddReferencesRequest,
  BrowseNextRequest,
  BrowseRequest,
  CallRequest,
  CreateMonitoredItemsRequest,
  CreateSubscriptionRequest,
  DeleteMonitoredItemsRequest,
  DeleteNodesRequest,
  DeleteReferencesRequest,
  DeleteSubscriptionsRequest,
  HistoryReadRequest,
  HistoryUpdateRequest,
  type IOpcType,
  ModifyMonitoredItemsRequest,
  ModifySubscriptionRequest,
  PublishRequest,
  QueryFirstRequest,
  QueryNextRequest,
  ReadRequest,
  RegisterNodesRequest,
  RepublishRequest,
  ServiceCounterDataType,
  SetMonitoringModeRequest,
  SetPublishingModeRequest,
  SetTriggeringRequest,
  TransferSubscriptionsRequest,
  TranslateBrowsePathsToNodeIdsRequest,
  UnregisterNodesRequest,
  WriteRequest,
} from 'opcjs-base'

/** The services with an own counter in `SessionDiagnosticsDataType` (OPC UA Part 5 §12.11), by their request. */
const COUNTED_SERVICES = [
  ['readCount', ReadRequest],
  ['historyReadCount', HistoryReadRequest],
  ['writeCount', WriteRequest],
  ['historyUpdateCount', HistoryUpdateRequest],
  ['callCount', CallRequest],
  ['createMonitoredItemsCount', CreateMonitoredItemsRequest],
  ['modifyMonitoredItemsCount', ModifyMonitoredItemsRequest],
  ['setMonitoringModeCount', SetMonitoringModeRequest],
  ['setTriggeringCount', SetTriggeringRequest],
  ['deleteMonitoredItemsCount', DeleteMonitoredItemsRequest],
  ['createSubscriptionCount', CreateSubscriptionRequest],
  ['modifySubscriptionCount', ModifySubscriptionRequest],
  ['setPublishingModeCount', SetPublishingModeRequest],
  ['publishCount', PublishRequest],
  ['republishCount', RepublishRequest],
  ['transferSubscriptionsCount', TransferSubscriptionsRequest],
  ['deleteSubscriptionsCount', DeleteSubscriptionsRequest],
  ['addNodesCount', AddNodesRequest],
  ['addReferencesCount', AddReferencesRequest],
  ['deleteNodesCount', DeleteNodesRequest],
  ['deleteReferencesCount', DeleteReferencesRequest],
  ['browseCount', BrowseRequest],
  ['browseNextCount', BrowseNextRequest],
  ['translateBrowsePathsToNodeIdsCount', TranslateBrowsePathsToNodeIdsRequest],
  ['queryFirstCount', QueryFirstRequest],
  ['queryNextCount', QueryNextRequest],
  ['registerNodesCount', RegisterNodesRequest],
  ['unregisterNodesCount', UnregisterNodesRequest],
] as const

type ServiceCounterName = (typeof COUNTED_SERVICES)[number][0] | 'totalRequestCount'

/** Counts the requests of a Session. */
export class SessionCounters {
  /** Requests that were rejected because the client was not authorized. */
  unauthorizedRequestCount = 0
  private readonly counters = new Map<ServiceCounterName, ServiceCounterDataType>()

  /** Counts a request that was received. */
  addRequest(request: IOpcType): void {
    this.getCounters(request).forEach(counter => counter.totalCount++)
  }

  /** Counts a request that was rejected as a whole. */
  addError(request: IOpcType, isUnauthorized: boolean): void {
    this.getCounters(request).forEach(counter => counter.errorCount++)
    this.unauthorizedRequestCount += Number(isUnauthorized)
  }

  /** Returns copies of all counters, also those that are 0. */
  toRecord(): Record<ServiceCounterName, ServiceCounterDataType> {
    const names = ['totalRequestCount' as const, ...COUNTED_SERVICES.map(([name]) => name)]
    return Object.fromEntries(
      names.map(name => [name, Object.assign(new ServiceCounterDataType(), this.getCounter(name))]),
    ) as Record<ServiceCounterName, ServiceCounterDataType>
  }

  private getCounters(request: IOpcType): ServiceCounterDataType[] {
    const service = COUNTED_SERVICES.find(([, requestClass]) => request instanceof requestClass)
    return [this.getCounter('totalRequestCount'), ...(service ? [this.getCounter(service[0])] : [])]
  }

  private getCounter(name: ServiceCounterName): ServiceCounterDataType {
    let counter = this.counters.get(name)
    if (counter === undefined) {
      counter = Object.assign(new ServiceCounterDataType(), { totalCount: 0, errorCount: 0 })
      this.counters.set(name, counter)
    }
    return counter
  }
}
