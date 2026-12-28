import {
  CreateMonitoredItemsRequest,
  CreateMonitoredItemsResponse,
  DataChangeFilter,
  DeleteMonitoredItemsRequest,
  DeleteMonitoredItemsResponse,
  DiagnosticInfo,
  EventFilter,
  ExtensionObject,
  type ILogger,
  type MonitoredItemCreateRequest,
  MonitoredItemCreateResult,
  type MonitoredItemModifyRequest,
  MonitoredItemModifyResult,
  type ModifyMonitoredItemsRequest,
  ModifyMonitoredItemsResponse,
  MonitoringModeEnum,
  NumericRange,
  type MonitoringParameters,
  type NodeId,
  type SetMonitoringModeRequest,
  SetMonitoringModeResponse,
  StatusCode,
  getLogger,
} from 'opcjs-base'

import { AttributeId, EventNotifierFlags } from '../addressSpace/node.js'
import { EventFilterEvaluator } from '../events/eventFilterEvaluator.js'
import { DataChangeDetector } from '../subscription/dataChangeDetector.js'
import { EventMonitoredItem } from '../subscription/eventMonitoredItem.js'
import type { Subscription } from '../subscription/subscription.js'
import type { SubscriptionManager } from '../subscription/subscriptionManager.js'
import { MAX_MONITORED_ITEMS_QUEUE_SIZE } from '../subscription/monitoredItem.js'
import { makeResponseHeader } from './responseHeader.js'

/**
 * Handles the OPC UA Monitored Items Service Set (Part 4 §5.13):
 *  - CreateMonitoredItems
 *  - ModifyMonitoredItems
 *  - DeleteMonitoredItems
 *  - SetMonitoringMode
 *
 * `SetTriggering` is not yet supported and falls through to the dispatcher's
 * default `BadServiceUnsupported`.
 */
export class MonitoredItemService {
  private readonly logger: ILogger

  constructor(private readonly subscriptionManager: SubscriptionManager) {
    this.logger = getLogger('services.MonitoredItemService')
  }

  // ── CreateMonitoredItems ──────────────────────────────────────────────

  createMonitoredItems(
    request: CreateMonitoredItemsRequest,
    authToken: NodeId,
  ): CreateMonitoredItemsResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const response = new CreateMonitoredItemsResponse()

    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    if (sub === undefined) {
      response.responseHeader = makeResponseHeader(
        requestHandle,
        StatusCode.BadSubscriptionIdInvalid,
      )
      response.results = []
      response.diagnosticInfos = []
      return response
    }

    const itemsToCreate: MonitoredItemCreateRequest[] = request.itemsToCreate ?? []
    const results: MonitoredItemCreateResult[] = itemsToCreate.map(itc => {
      const itemToMonitor = itc.itemToMonitor
      if (itemToMonitor?.nodeId === undefined || itemToMonitor.nodeId === null) {
        return makeFailedResult(StatusCode.BadNodeIdInvalid)
      }

      const indexRange = itemToMonitor.indexRange || undefined
      if (indexRange !== undefined && NumericRange.parse(indexRange) === undefined) {
        return makeFailedResult(StatusCode.BadIndexRangeInvalid)
      }

      const params = itc.requestedParameters
      if (hasUnknownFilter(params)) {
        return makeFailedResult(StatusCode.BadMonitoredItemFilterUnsupported)
      }

      if (itemToMonitor.attributeId === AttributeId.EventNotifier) {
        return this.createEventMonitoredItem(sub, itc)
      }
      const detector = this.createDetector(itemToMonitor.nodeId, itemToMonitor.attributeId, params)
      if (!(detector instanceof DataChangeDetector)) {
        return makeFailedResult(detector)
      }

      const monitoringMode = itc.monitoringMode ?? MonitoringModeEnum.Reporting
      const queueSize = Math.min(MAX_MONITORED_ITEMS_QUEUE_SIZE, Math.max(1, params?.queueSize ?? 1))

      const mi = sub.addMonitoredItem({
        nodeId: itemToMonitor.nodeId,
        attributeId: itemToMonitor.attributeId,
        clientHandle: params?.clientHandle ?? 0,
        queueSize,
        monitoringMode,
        indexRange,
        detector,
      })

      const result = new MonitoredItemCreateResult()
      result.statusCode = StatusCode.Good
      result.monitoredItemId = mi.monitoredItemId
      result.revisedSamplingInterval = mi.revisedSamplingInterval
      result.revisedQueueSize = mi.revisedQueueSize
      result.filterResult = ExtensionObject.newEmpty()
      return result
    })

    response.responseHeader = makeResponseHeader(requestHandle)
    response.results = results
    response.diagnosticInfos = new Array<DiagnosticInfo>(results.length).fill(
      new DiagnosticInfo(),
    )
    this.logger.debug(
      `Created ${results.length} monitored item(s) on subscription ${request.subscriptionId}`,
    )
    return response
  }

  // ── ModifyMonitoredItems ───────────────────────────────────────────────

  /**
   * Handles `ModifyMonitoredItemsRequest` → `ModifyMonitoredItemsResponse`
   * (Part 4 §5.13.3). Only `queueSize` and the filter are revisable in this implementation —
   * `samplingInterval` always mirrors the owning Subscription's
   * `publishingInterval` (Base Info Fixed SamplingInterval CU).
   */
  modifyMonitoredItems(
    request: ModifyMonitoredItemsRequest,
    authToken: NodeId,
  ): ModifyMonitoredItemsResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const response = new ModifyMonitoredItemsResponse()

    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    if (sub === undefined) {
      response.responseHeader = makeResponseHeader(
        requestHandle,
        StatusCode.BadSubscriptionIdInvalid,
      )
      response.results = []
      response.diagnosticInfos = []
      return response
    }

    const itemsToModify: MonitoredItemModifyRequest[] = request.itemsToModify ?? []
    const results = itemsToModify.map(itm => {
      if (sub.getMonitoredItem(itm.monitoredItemId) instanceof EventMonitoredItem) {
        return this.modifyEventMonitoredItem(sub, itm)
      }
      const result = new MonitoredItemModifyResult()
      const queueSize = Math.min(
        MAX_MONITORED_ITEMS_QUEUE_SIZE,
        Math.max(1, itm.requestedParameters?.queueSize ?? 1),
      )
      const statusCode = this.modifyDataMonitoredItem(sub, itm, queueSize)
      const mi = statusCode === StatusCode.Good ? sub.getMonitoredItem(itm.monitoredItemId) : undefined

      result.statusCode = statusCode
      result.revisedSamplingInterval = mi?.revisedSamplingInterval ?? 0
      result.revisedQueueSize = mi?.revisedQueueSize ?? 0
      result.filterResult = ExtensionObject.newEmpty()
      return result
    })

    response.responseHeader = makeResponseHeader(requestHandle)
    response.results = results
    response.diagnosticInfos = new Array<DiagnosticInfo>(results.length).fill(new DiagnosticInfo())
    return response
  }

  // ── Data changes ───────────────────────────────────────────────────────

  private modifyDataMonitoredItem(
    sub: Subscription,
    { monitoredItemId, requestedParameters }: MonitoredItemModifyRequest,
    queueSize: number,
  ): StatusCode {
    const item = sub.getMonitoredItem(monitoredItemId)
    if (item === undefined) {
      return StatusCode.BadMonitoredItemIdInvalid
    }
    if (hasUnknownFilter(requestedParameters)) {
      return StatusCode.BadMonitoredItemFilterUnsupported
    }
    const detector = this.createDetector(item.nodeId, item.attributeId, requestedParameters)
    return detector instanceof DataChangeDetector
      ? sub.modifyMonitoredItem(monitoredItemId, queueSize, detector)
      : detector
  }

  /** Checks the filter for data changes. Returns the StatusCode for the client if it is refused. */
  private createDetector(
    nodeId: NodeId,
    attributeId: number,
    parameters: MonitoringParameters | undefined,
  ): DataChangeDetector | StatusCode {
    const filter = parameters?.filter?.data
    if (filter === undefined) {
      return DataChangeDetector.default
    }
    if (filter instanceof DataChangeFilter) {
      return DataChangeDetector.create(this.subscriptionManager.addressSpace, nodeId, attributeId, filter)
    }
    return filter instanceof EventFilter
      ? StatusCode.BadFilterNotAllowed
      : StatusCode.BadMonitoredItemFilterUnsupported
  }

  // ── Events ─────────────────────────────────────────────────────────────

  /** Creates a monitored item that reports the Events of an Object or a View. */
  private createEventMonitoredItem(
    sub: Subscription,
    { itemToMonitor, monitoringMode, requestedParameters }: MonitoredItemCreateRequest,
  ): MonitoredItemCreateResult {
    const notifier = this.subscriptionManager.addressSpace.read(itemToMonitor.nodeId, AttributeId.EventNotifier)
    if (notifier.value === undefined) {
      return makeFailedResult(notifier.statusCode ?? StatusCode.BadAttributeIdInvalid)
    }
    if ((Number(notifier.value.value) & EventNotifierFlags.SubscribeToEvents) === 0) {
      return makeFailedResult(StatusCode.BadNotSupported)
    }
    const { filterResult, evaluator, statusCode } = this.evaluateFilter(requestedParameters)
    if (evaluator === undefined) {
      return makeFailedResult(statusCode, filterResult)
    }

    const item = sub.addEventMonitoredItem({
      nodeId: itemToMonitor.nodeId,
      clientHandle: requestedParameters.clientHandle,
      monitoringMode: monitoringMode ?? MonitoringModeEnum.Reporting,
      evaluator,
      discardOldest: requestedParameters.discardOldest ?? true,
    })
    const result = new MonitoredItemCreateResult()
    result.statusCode = StatusCode.Good
    result.monitoredItemId = item.monitoredItemId
    result.revisedSamplingInterval = item.revisedSamplingInterval
    result.revisedQueueSize = item.revisedQueueSize
    result.filterResult = filterResult
    return result
  }

  private modifyEventMonitoredItem(
    sub: Subscription,
    { monitoredItemId, requestedParameters }: MonitoredItemModifyRequest,
  ): MonitoredItemModifyResult {
    const { filterResult, evaluator, statusCode } = this.evaluateFilter(requestedParameters)
    const result = new MonitoredItemModifyResult()
    result.statusCode =
      evaluator === undefined
        ? statusCode
        : sub.modifyEventMonitoredItem(monitoredItemId, evaluator, requestedParameters.discardOldest ?? true)
    const item = sub.getMonitoredItem(monitoredItemId)
    result.revisedSamplingInterval = item?.revisedSamplingInterval ?? 0
    result.revisedQueueSize = item?.revisedQueueSize ?? 0
    result.filterResult = filterResult
    return result
  }

  /** Checks the EventFilter, which every monitored item for Events needs because it selects the fields. */
  private evaluateFilter(parameters: MonitoringParameters | undefined): {
    filterResult: ExtensionObject
    evaluator?: EventFilterEvaluator
    /** Only meaningful without an evaluator. */
    statusCode: StatusCode
  } {
    const filter = parameters?.filter?.data
    if (!(filter instanceof EventFilter)) {
      return {
        filterResult: ExtensionObject.newEmpty(),
        statusCode: filter === undefined ? StatusCode.BadMonitoredItemFilterInvalid : StatusCode.BadFilterNotAllowed,
      }
    }
    const { result, evaluator } = EventFilterEvaluator.create(this.subscriptionManager.addressSpace, filter)
    return {
      filterResult: ExtensionObject.newBinary(result),
      evaluator,
      statusCode: StatusCode.BadMonitoredItemFilterInvalid,
    }
  }

  // ── SetMonitoringMode ──────────────────────────────────────────────────

  /** Handles `SetMonitoringModeRequest` → `SetMonitoringModeResponse` (Part 4 §5.13.4). */
  setMonitoringMode(
    request: SetMonitoringModeRequest,
    authToken: NodeId,
  ): SetMonitoringModeResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const response = new SetMonitoringModeResponse()

    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    if (sub === undefined) {
      response.responseHeader = makeResponseHeader(
        requestHandle,
        StatusCode.BadSubscriptionIdInvalid,
      )
      response.results = []
      response.diagnosticInfos = []
      return response
    }

    const ids = request.monitoredItemIds ?? []
    const results = sub.setMonitoringMode(ids, request.monitoringMode)

    response.responseHeader = makeResponseHeader(requestHandle)
    response.results = results
    response.diagnosticInfos = []
    return response
  }

  // ── DeleteMonitoredItems ──────────────────────────────────────────────

  deleteMonitoredItems(
    request: DeleteMonitoredItemsRequest,
    authToken: NodeId,
  ): DeleteMonitoredItemsResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const response = new DeleteMonitoredItemsResponse()

    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    if (sub === undefined) {
      response.responseHeader = makeResponseHeader(
        requestHandle,
        StatusCode.BadSubscriptionIdInvalid,
      )
      response.results = []
      response.diagnosticInfos = []
      return response
    }

    const ids = request.monitoredItemIds ?? []
    const results = sub.deleteMonitoredItems(ids)

    response.responseHeader = makeResponseHeader(requestHandle)
    response.results = results
    response.diagnosticInfos = []
    return response
  }
}

function makeFailedResult(
  statusCode: StatusCode,
  filterResult: ExtensionObject = ExtensionObject.newEmpty(),
): MonitoredItemCreateResult {
  const result = new MonitoredItemCreateResult()
  result.statusCode = statusCode
  result.monitoredItemId = 0
  result.revisedSamplingInterval = 0
  result.revisedQueueSize = 0
  result.filterResult = filterResult
  return result
}

/**
 * Whether the filter is of a type that the server does not know. It must not be ignored, or the
 * client would believe that it is applied (OPC UA Part 4 §5.13.2.4).
 */
function hasUnknownFilter(parameters: MonitoringParameters | undefined): boolean {
  return parameters?.filter?.body !== undefined
}
