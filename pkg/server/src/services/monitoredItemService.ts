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
  PermissionFlags,
  type MonitoringParameters,
  type NodeId,
  type ReadValueId,
  type SetMonitoringModeRequest,
  SetMonitoringModeResponse,
  type SetTriggeringRequest,
  SetTriggeringResponse,
  StatusCode,
  type TimestampsToReturnEnum,
  getLogger,
} from 'opcjs-base'

import { AttributeId, EventNotifierFlags } from '../addressSpace/node.js'
import { EventFilterEvaluator } from '../events/eventFilterEvaluator.js'
import { DataChangeDetector } from '../subscription/dataChangeDetector.js'
import { EventMonitoredItem } from '../subscription/eventMonitoredItem.js'
import type { Subscription } from '../subscription/subscription.js'
import { checkAccess } from '../security/accessControl.js'
import type { SubscriptionManager } from '../subscription/subscriptionManager.js'
import { MAX_MONITORED_ITEMS_QUEUE_SIZE, reviseSamplingInterval } from '../subscription/monitoredItem.js'
import type { MonitoredItem, MonitoredItemSettings } from '../subscription/monitoredItem.js'
import { makeResponseHeader } from './responseHeader.js'
import { areTimestampsValid } from './timestamps.js'

/**
 * Handles the OPC UA Monitored Items Service Set (Part 4 §5.13):
 *  - CreateMonitoredItems
 *  - ModifyMonitoredItems
 *  - DeleteMonitoredItems
 *  - SetMonitoringMode
 *  - SetTriggering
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
    const { subscriptionId, timestampsToReturn } = request
    const itemsToCreate: MonitoredItemCreateRequest[] = request.itemsToCreate ?? []
    const sub = this.subscriptionManager.getOwned(subscriptionId, authToken)
    const serviceResult = checkItemsRequest(sub, itemsToCreate, timestampsToReturn)

    const response = new CreateMonitoredItemsResponse()
    response.responseHeader = makeResponseHeader(request.requestHeader?.requestHandle ?? 0, serviceResult)
    response.results =
      sub !== undefined && serviceResult === StatusCode.Good
        ? this.createItems(sub, itemsToCreate, timestampsToReturn)
        : []
    response.diagnosticInfos = makeDiagnosticInfos(response.results.length)
    this.logger.debug(`Created ${response.results.length} monitored item(s) on subscription ${subscriptionId}`)
    return response
  }

  /** Creates items until the Subscription or the server has as many as allowed. */
  private createItems(
    sub: Subscription,
    requests: readonly MonitoredItemCreateRequest[],
    timestampsToReturn: TimestampsToReturnEnum,
  ): MonitoredItemCreateResult[] {
    let free = this.subscriptionManager.getFreeMonitoredItems(sub)
    return requests.map(request => {
      if (free <= 0) {
        return makeFailedResult(StatusCode.BadTooManyMonitoredItems)
      }
      const result = this.createMonitoredItem(sub, request, timestampsToReturn)
      if (result.statusCode === StatusCode.Good) {
        free--
      }
      return result
    })
  }

  private createMonitoredItem(
    sub: Subscription,
    request: MonitoredItemCreateRequest,
    timestampsToReturn: TimestampsToReturnEnum,
  ): MonitoredItemCreateResult {
    const { itemToMonitor, requestedParameters } = request
    const monitoringMode = request.monitoringMode ?? MonitoringModeEnum.Reporting
    const statusCode = this.checkItemToMonitor(itemToMonitor)
    if (statusCode !== StatusCode.Good) {
      return makeFailedResult(statusCode)
    }
    if (!isMonitoringMode(monitoringMode)) {
      return makeFailedResult(StatusCode.BadMonitoringModeInvalid)
    }
    if (hasUnknownFilter(requestedParameters)) {
      return makeFailedResult(StatusCode.BadMonitoredItemFilterUnsupported)
    }

    const { nodeId, attributeId, indexRange } = itemToMonitor
    if (attributeId === AttributeId.EventNotifier) {
      return this.createEventMonitoredItem(sub, request, monitoringMode)
    }
    const detector = this.createDetector(nodeId, attributeId, requestedParameters)
    if (!(detector instanceof DataChangeDetector)) {
      return makeFailedResult(detector)
    }
    const item = sub.addMonitoredItem({
      ...makeSettings(sub, requestedParameters, timestampsToReturn, detector),
      nodeId,
      attributeId,
      indexRange: indexRange || undefined,
      monitoringMode,
    })
    return makeCreateResult(item)
  }

  /**
   * Checks what does not change during the lifetime of an item. Whether the value can be read is only
   * reported with the notifications, because it can change (§5.13.2.1).
   */
  private checkItemToMonitor(itemToMonitor: ReadValueId | undefined): StatusCode {
    const { nodeId, attributeId = 0, indexRange } = itemToMonitor ?? {}
    if (!nodeId) {
      return StatusCode.BadNodeIdInvalid
    }
    const { addressSpace } = this.subscriptionManager
    if (addressSpace.getNode(nodeId) === undefined) {
      return StatusCode.BadNodeIdUnknown
    }
    if (addressSpace.read(nodeId, attributeId).statusCode === StatusCode.BadAttributeIdInvalid) {
      return StatusCode.BadAttributeIdInvalid
    }
    return indexRange && NumericRange.parse(indexRange) === undefined ? StatusCode.BadIndexRangeInvalid : StatusCode.Good
  }

  // ── ModifyMonitoredItems ───────────────────────────────────────────────

  /** Handles `ModifyMonitoredItemsRequest` → `ModifyMonitoredItemsResponse` (Part 4 §5.13.3). */
  modifyMonitoredItems(
    request: ModifyMonitoredItemsRequest,
    authToken: NodeId,
  ): ModifyMonitoredItemsResponse {
    const { timestampsToReturn } = request
    const itemsToModify: MonitoredItemModifyRequest[] = request.itemsToModify ?? []
    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    const serviceResult = checkItemsRequest(sub, itemsToModify, timestampsToReturn)

    const response = new ModifyMonitoredItemsResponse()
    response.responseHeader = makeResponseHeader(request.requestHeader?.requestHandle ?? 0, serviceResult)
    response.results =
      sub !== undefined && serviceResult === StatusCode.Good
        ? itemsToModify.map(item => this.modifyMonitoredItem(sub, item, timestampsToReturn))
        : []
    response.diagnosticInfos = makeDiagnosticInfos(response.results.length)
    return response
  }

  private modifyMonitoredItem(
    sub: Subscription,
    { monitoredItemId, requestedParameters }: MonitoredItemModifyRequest,
    timestampsToReturn: TimestampsToReturnEnum,
  ): MonitoredItemModifyResult {
    const item = sub.getMonitoredItem(monitoredItemId)
    if (item === undefined) {
      return makeModifyResult(StatusCode.BadMonitoredItemIdInvalid)
    }
    if (hasUnknownFilter(requestedParameters)) {
      return makeModifyResult(StatusCode.BadMonitoredItemFilterUnsupported)
    }
    if (item instanceof EventMonitoredItem) {
      return this.modifyEventMonitoredItem(item, requestedParameters)
    }
    const detector = this.createDetector(item.nodeId, item.attributeId, requestedParameters)
    if (!(detector instanceof DataChangeDetector)) {
      return makeModifyResult(detector)
    }
    sub.modifyMonitoredItem(item, makeSettings(sub, requestedParameters, timestampsToReturn, detector))
    return makeModifyResult(StatusCode.Good, item)
  }

  // ── Data changes ───────────────────────────────────────────────────────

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
    { itemToMonitor, requestedParameters }: MonitoredItemCreateRequest,
    monitoringMode: MonitoringModeEnum,
  ): MonitoredItemCreateResult {
    const notifier = this.subscriptionManager.addressSpace.read(itemToMonitor.nodeId, AttributeId.EventNotifier)
    if (notifier.value === undefined) {
      return makeFailedResult(notifier.statusCode ?? StatusCode.BadAttributeIdInvalid)
    }
    if ((Number(notifier.value.value) & EventNotifierFlags.SubscribeToEvents) === 0) {
      return makeFailedResult(StatusCode.BadNotSupported)
    }
    // Unlike a value, an Event item could not report later that the notifier is hidden from the user.
    const access = checkAccess(
      this.subscriptionManager.addressSpace, sub.owner, itemToMonitor.nodeId, PermissionFlags.Browse,
    )
    if (access !== StatusCode.Good) {
      return makeFailedResult(access)
    }
    const { filterResult, evaluator, statusCode } = this.evaluateFilter(requestedParameters)
    if (evaluator === undefined) {
      return makeFailedResult(statusCode, filterResult)
    }

    const item = sub.addEventMonitoredItem({
      nodeId: itemToMonitor.nodeId,
      clientHandle: requestedParameters.clientHandle,
      monitoringMode,
      evaluator,
      discardOldest: requestedParameters.discardOldest ?? true,
    })
    return makeCreateResult(item, filterResult)
  }

  private modifyEventMonitoredItem(
    item: EventMonitoredItem,
    parameters: MonitoringParameters,
  ): MonitoredItemModifyResult {
    const { filterResult, evaluator, statusCode } = this.evaluateFilter(parameters)
    if (evaluator === undefined) {
      return makeModifyResult(statusCode, undefined, filterResult)
    }
    item.modify({
      clientHandle: parameters.clientHandle,
      evaluator,
      discardOldest: parameters.discardOldest ?? true,
    })
    return makeModifyResult(StatusCode.Good, item, filterResult)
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
    const ids = request.monitoredItemIds ?? []
    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    let serviceResult = checkItemsRequest(sub, ids)
    if (serviceResult === StatusCode.Good && !isMonitoringMode(request.monitoringMode)) {
      serviceResult = StatusCode.BadMonitoringModeInvalid
    }

    const response = new SetMonitoringModeResponse()
    response.responseHeader = makeResponseHeader(request.requestHeader?.requestHandle ?? 0, serviceResult)
    response.results =
      sub !== undefined && serviceResult === StatusCode.Good ? sub.setMonitoringMode(ids, request.monitoringMode) : []
    response.diagnosticInfos = []
    return response
  }

  // ── SetTriggering ──────────────────────────────────────────────────────

  /** Handles `SetTriggeringRequest` → `SetTriggeringResponse` (Part 4 §5.13.5). */
  setTriggering(request: SetTriggeringRequest, authToken: NodeId): SetTriggeringResponse {
    const linksToAdd = request.linksToAdd ?? []
    const linksToRemove = request.linksToRemove ?? []
    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    let serviceResult = checkItemsRequest(sub, [...linksToAdd, ...linksToRemove])
    if (serviceResult === StatusCode.Good && sub?.getMonitoredItem(request.triggeringItemId) === undefined) {
      serviceResult = StatusCode.BadMonitoredItemIdInvalid
    }

    const results =
      sub !== undefined && serviceResult === StatusCode.Good
        ? sub.setTriggering(request.triggeringItemId, linksToAdd, linksToRemove)
        : { addResults: [], removeResults: [] }
    const response = new SetTriggeringResponse()
    response.responseHeader = makeResponseHeader(request.requestHeader?.requestHandle ?? 0, serviceResult)
    response.addResults = results.addResults
    response.addDiagnosticInfos = []
    response.removeResults = results.removeResults
    response.removeDiagnosticInfos = []
    return response
  }

  // ── DeleteMonitoredItems ──────────────────────────────────────────────

  deleteMonitoredItems(
    request: DeleteMonitoredItemsRequest,
    authToken: NodeId,
  ): DeleteMonitoredItemsResponse {
    const ids = request.monitoredItemIds ?? []
    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    const serviceResult = checkItemsRequest(sub, ids)

    const response = new DeleteMonitoredItemsResponse()
    response.responseHeader = makeResponseHeader(request.requestHeader?.requestHandle ?? 0, serviceResult)
    response.results =
      sub !== undefined && serviceResult === StatusCode.Good ? sub.deleteMonitoredItems(ids) : []
    response.diagnosticInfos = []
    return response
  }
}

/** Returns the result of a service for items of a Subscription, before they are looked at one by one. */
function checkItemsRequest(
  sub: Subscription | undefined,
  items: readonly unknown[],
  timestampsToReturn?: TimestampsToReturnEnum,
): StatusCode {
  if (sub === undefined) {
    return StatusCode.BadSubscriptionIdInvalid
  }
  if (timestampsToReturn !== undefined && !areTimestampsValid(timestampsToReturn)) {
    return StatusCode.BadTimestampsToReturnInvalid
  }
  return items.length === 0 ? StatusCode.BadNothingToDo : StatusCode.Good
}

function isMonitoringMode(mode: MonitoringModeEnum): boolean {
  return MonitoringModeEnum[mode] !== undefined
}

/** Revises the parameters of an item that samples an Attribute. */
function makeSettings(
  sub: Subscription,
  parameters: MonitoringParameters | undefined,
  timestampsToReturn: TimestampsToReturnEnum,
  detector: DataChangeDetector,
): MonitoredItemSettings {
  const { clientHandle = 0, samplingInterval = -1, queueSize = 1, discardOldest = true } = parameters ?? {}
  return {
    clientHandle,
    samplingInterval: reviseSamplingInterval(samplingInterval, sub.revisedPublishingInterval),
    queueSize: Math.min(MAX_MONITORED_ITEMS_QUEUE_SIZE, Math.max(1, queueSize)),
    discardOldest,
    timestampsToReturn,
    detector,
  }
}

function makeDiagnosticInfos(count: number): DiagnosticInfo[] {
  return new Array<DiagnosticInfo>(count).fill(new DiagnosticInfo())
}

function makeCreateResult(
  item: MonitoredItem | EventMonitoredItem,
  filterResult: ExtensionObject = ExtensionObject.newEmpty(),
): MonitoredItemCreateResult {
  const result = new MonitoredItemCreateResult()
  result.statusCode = StatusCode.Good
  result.monitoredItemId = item.monitoredItemId
  result.revisedSamplingInterval = item.revisedSamplingInterval
  result.revisedQueueSize = item.revisedQueueSize
  result.filterResult = filterResult
  return result
}

function makeModifyResult(
  statusCode: StatusCode,
  item?: MonitoredItem | EventMonitoredItem,
  filterResult: ExtensionObject = ExtensionObject.newEmpty(),
): MonitoredItemModifyResult {
  const result = new MonitoredItemModifyResult()
  result.statusCode = statusCode
  result.revisedSamplingInterval = item?.revisedSamplingInterval ?? 0
  result.revisedQueueSize = item?.revisedQueueSize ?? 0
  result.filterResult = filterResult
  return result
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
