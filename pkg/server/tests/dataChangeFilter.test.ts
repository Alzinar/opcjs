import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CreateMonitoredItemsRequest,
  DataChangeFilter,
  DataChangeTriggerEnum,
  DataValue,
  DeadbandTypeEnum,
  ExtensionObject,
  ModifyMonitoredItemsRequest,
  MonitoredItemCreateRequest,
  MonitoredItemModifyRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  NodeId,
  Range,
  ReadValueId,
  RequestHeader,
  StatusCode,
  TimestampsToReturnEnum,
  Variant,
  uaDouble,
  uaInt32,
  uaInt64,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { DataTypeIds, ReferenceTypeIds } from '../src/addressSpace/wellKnownIds.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { MonitoredItem } from '../src/subscription/monitoredItem.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { makeOwner } from './subscriptionOwner.js'

const { Status, StatusValue, StatusValueTimestamp } = DataChangeTriggerEnum
const { None, Absolute, Percent } = DeadbandTypeEnum
const variableId = NodeId.newNumeric(1, 5000)
const authToken = NodeId.newNumeric(0, 77)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function makeFilter(trigger: number, deadbandType: number = None, deadbandValue = 0): DataChangeFilter {
  const filter = new DataChangeFilter()
  filter.trigger = trigger
  filter.deadbandType = deadbandType
  filter.deadbandValue = deadbandValue
  return filter
}

function makeParameters(filter?: DataChangeFilter): MonitoringParameters {
  const parameters = new MonitoringParameters()
  parameters.clientHandle = 1
  parameters.queueSize = 100
  parameters.filter = filter ? ExtensionObject.newBinary(filter) : ExtensionObject.newEmpty()
  return parameters
}

function makeStack(initial: Variant = Variant.newFrom(uaDouble(0)), dataType: number = DataTypeIds.Double, range?: [number, number]) {
  const addressSpace = new AddressSpace()
  addressSpace.addVariable(variableId, 'Variable', NodeId.newNumeric(0, dataType), initial, initial.isArray() ? 1 : -1)
  const rangeId = NodeId.newNumeric(1, 5001)
  const setRange = ([low, high]: [number, number]) => {
    const value = new Range()
    value.low = low
    value.high = high
    addressSpace.write(rangeId, AttributeId.Value, new DataValue(Variant.newFrom(ExtensionObject.newBinary(value)), StatusCode.Good))
  }
  if (range) {
    addressSpace.addVariable(rangeId, 'EURange', NodeId.newNumeric(0, DataTypeIds.Structure), Variant.newNull())
    addressSpace.addReference(variableId, NodeId.newNumeric(0, ReferenceTypeIds.HasProperty), rangeId)
    setRange(range)
  }
  const manager = new SubscriptionManager(addressSpace)
  const subscription = manager.createSubscription({
    owner: makeOwner(authToken),
    requestedPublishingInterval: 100,
    requestedMaxKeepAliveCount: 5,
    requestedLifetimeCount: 100,
    maxNotificationsPerPublish: 100,
    publishingEnabled: true,
    priority: 1,
  })
  const service = new MonitoredItemService(manager)

  const create = (filter?: DataChangeFilter, attributeId: number = AttributeId.Value, nodeId = variableId) => {
    const item = new MonitoredItemCreateRequest()
    item.itemToMonitor = new ReadValueId()
    item.itemToMonitor.nodeId = nodeId
    item.itemToMonitor.attributeId = attributeId
    item.monitoringMode = MonitoringModeEnum.Reporting
    item.requestedParameters = makeParameters(filter)
    const request = new CreateMonitoredItemsRequest()
    request.requestHeader = new RequestHeader()
    request.subscriptionId = subscription.subscriptionId
    request.timestampsToReturn = TimestampsToReturnEnum.Source
    request.itemsToCreate = [item]
    return service.createMonitoredItems(request, authToken).results[0]
  }
  const modify = (monitoredItemId: number, filter?: DataChangeFilter) => {
    const item = new MonitoredItemModifyRequest()
    item.monitoredItemId = monitoredItemId
    item.requestedParameters = makeParameters(filter)
    const request = new ModifyMonitoredItemsRequest()
    request.requestHeader = new RequestHeader()
    request.subscriptionId = subscription.subscriptionId
    request.timestampsToReturn = TimestampsToReturnEnum.Source
    request.itemsToModify = [item]
    return service.modifyMonitoredItems(request, authToken).results[0].statusCode
  }
  /** Writes the values one after the other, and returns those that are reported. */
  const report = (monitoredItemId: number, values: DataValue[]): DataValue[] => {
    const item = subscription.getMonitoredItem(monitoredItemId) as MonitoredItem
    item.takeNotifications(Infinity)
    for (const value of values) {
      addressSpace.write(variableId, AttributeId.Value, value)
      item.sample()
    }
    return item.takeNotifications(Infinity).map(({ value }) => value)
  }
  return { create, modify, report, setRange }
}

const doubles = (...values: number[]) => values.map(value => new DataValue(Variant.newFrom(uaDouble(value)), StatusCode.Good))
const getValues = (values: DataValue[]) => values.map(({ value }) => value?.value)

describe('the trigger of a DataChangeFilter', () => {
  const time = (seconds: number) => new Date(seconds * 1000)
  const changes = [
    new DataValue(Variant.newFrom(uaDouble(1)), StatusCode.Good, time(1)),
    new DataValue(Variant.newFrom(uaDouble(1)), StatusCode.Good, time(2)),
    new DataValue(Variant.newFrom(uaDouble(1)), StatusCode.Uncertain, time(2)),
  ]

  it.each([
    ['Status', Status, [2]],
    ['StatusValue', StatusValue, [0, 2]],
    ['StatusValueTimestamp', StatusValueTimestamp, [0, 1, 2]],
  ])('%s selects what is reported', (_, trigger, expected) => {
    const { create, report } = makeStack()
    const { statusCode, monitoredItemId } = create(makeFilter(trigger))

    expect(statusCode).toBe(StatusCode.Good)
    expect(report(monitoredItemId, changes)).toEqual(expected.map(index => changes[index]))
  })

  it('can compare 64 bit integers without a filter', () => {
    const { create, report } = makeStack(Variant.newFrom(uaInt64(1n)), DataTypeIds.Int64)
    const values = [1n, 2n].map(value => new DataValue(Variant.newFrom(uaInt64(value)), StatusCode.Good))

    expect(getValues(report(create().monitoredItemId, values))).toEqual([2n])
  })

  it('is StatusValue without a filter', () => {
    const { create, report } = makeStack()

    expect(report(create().monitoredItemId, changes)).toEqual([changes[0], changes[2]])
  })
})

describe('an absolute deadband', () => {
  it('holds back changes up to its size, compared to the last reported value (§7.22.2)', () => {
    const { create, report } = makeStack()
    const { monitoredItemId } = create(makeFilter(StatusValue, Absolute, 10))

    expect(getValues(report(monitoredItemId, doubles(6, 10, 10.5, 1, 0.4, 20)))).toEqual([10.5, 0.4, 20])
  })

  it('is ignored if the status changes, or if the trigger is the status', () => {
    const { create, report } = makeStack()
    const { monitoredItemId } = create(makeFilter(StatusValue, Absolute, 10))
    const uncertain = new DataValue(Variant.newFrom(uaDouble(1)), StatusCode.Uncertain)
    expect(report(monitoredItemId, [uncertain])).toEqual([uncertain])

    expect(create(makeFilter(Status, Percent, 500)).statusCode).toBe(StatusCode.Good)
  })

  it('reports the whole array if one element or the length changes', () => {
    const array = (...values: number[]) => Variant.newFrom(values.map(uaDouble))
    const { create, report } = makeStack(array(0, 0))
    const { monitoredItemId } = create(makeFilter(StatusValue, Absolute, 5))
    const values = [array(5, 5), array(1, 6), array(1, 6, 1)].map(value => new DataValue(value, StatusCode.Good))

    expect(report(monitoredItemId, values)).toEqual(values.slice(1))
  })

  it('compares 64 bit integers exactly', () => {
    const large = 2n ** 60n
    const { create, report } = makeStack(Variant.newFrom(uaInt64(large)), DataTypeIds.Int64)
    const { monitoredItemId } = create(makeFilter(StatusValue, Absolute, 2))
    const values = [large + 2n, large + 3n].map(value => new DataValue(Variant.newFrom(uaInt64(value)), StatusCode.Good))

    expect(getValues(report(monitoredItemId, values))).toEqual([large + 3n])
  })

  it('reports a change from or to NaN once', () => {
    const { create, report } = makeStack()
    const { monitoredItemId } = create(makeFilter(StatusValue, Absolute, 5))

    expect(getValues(report(monitoredItemId, doubles(NaN, NaN, 1, Infinity, Infinity)))).toEqual([NaN, 1, Infinity])
  })
})

describe('a percent deadband', () => {
  it('is relative to the current EURange (Part 8 §7.2)', () => {
    const { create, report, setRange } = makeStack(undefined, undefined, [100, 300])
    const { monitoredItemId } = create(makeFilter(StatusValue, Percent, 10))

    expect(getValues(report(monitoredItemId, doubles(20, 21)))).toEqual([21])
    setRange([0, 1000])
    expect(getValues(report(monitoredItemId, doubles(121, 122)))).toEqual([122])
  })

  it('needs an EURange', () => {
    expect(makeStack().create(makeFilter(StatusValue, Percent, 10)).statusCode).toBe(
      StatusCode.BadMonitoredItemFilterUnsupported,
    )
  })
})

describe('a DataChangeFilter', () => {
  it.each([
    ['a negative deadband', StatusValue, Absolute, -1, StatusCode.BadDeadbandFilterInvalid],
    ['a deadband that is not a number', StatusValue, Absolute, NaN, StatusCode.BadDeadbandFilterInvalid],
    ['more than 100 percent', StatusValue, Percent, 101, StatusCode.BadDeadbandFilterInvalid],
    ['an unknown type of deadband', StatusValue, 3, 1, StatusCode.BadDeadbandFilterInvalid],
    ['an unknown trigger', 3, None, 0, StatusCode.BadMonitoredItemFilterInvalid],
  ])('is refused with %s', (_, trigger, type, value, statusCode) => {
    const { create } = makeStack(undefined, undefined, [0, 100])

    expect(create(makeFilter(trigger, type, value))).toMatchObject({ statusCode, monitoredItemId: 0 })
  })

  it('is refused for other attributes than the value, and a deadband for other values than numbers', () => {
    const deadband = makeFilter(StatusValue, Absolute, 1)
    const { create } = makeStack()
    expect(create(makeFilter(StatusValue), AttributeId.DisplayName).statusCode).toBe(StatusCode.BadFilterNotAllowed)
    expect(create(deadband, AttributeId.Value, NodeId.newNumeric(1, 9999)).statusCode).toBe(StatusCode.BadNodeIdUnknown)

    const text = makeStack(Variant.newFrom('x'), DataTypeIds.String)
    expect(text.create(deadband).statusCode).toBe(StatusCode.BadFilterNotAllowed)
    expect(text.create(makeFilter(StatusValue)).statusCode).toBe(StatusCode.Good)
  })

  it('can be replaced and removed, and stays the same if the new one is invalid', () => {
    const { create, modify, report } = makeStack(Variant.newFrom(uaInt32(0)), DataTypeIds.Int32)
    const { monitoredItemId } = create()
    const integers = (...values: number[]) =>
      values.map(value => new DataValue(Variant.newFrom(uaInt32(value)), StatusCode.Good))

    expect(modify(monitoredItemId, makeFilter(StatusValue, Absolute, 5))).toBe(StatusCode.Good)
    expect(modify(monitoredItemId, makeFilter(StatusValue, Absolute, -5))).toBe(StatusCode.BadDeadbandFilterInvalid)
    expect(getValues(report(monitoredItemId, integers(5, 6)))).toEqual([6])
    expect(modify(monitoredItemId)).toBe(StatusCode.Good)
    expect(getValues(report(monitoredItemId, integers(7)))).toEqual([7])
  })
})
