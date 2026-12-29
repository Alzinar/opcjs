/** Unit tests for the Monitored Items Service Set (OPC 10000-4 §5.13), except for filters and events. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CreateMonitoredItemsRequest,
  type DataChangeNotification,
  DataValue,
  DeleteMonitoredItemsRequest,
  ExtensionObject,
  ModifyMonitoredItemsRequest,
  MonitoredItemCreateRequest,
  MonitoredItemModifyRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  NodeId,
  PublishRequest,
  type PublishResponse,
  QualifiedName,
  ReadValueId,
  RequestHeader,
  SetMonitoringModeRequest,
  SetTriggeringRequest,
  StatusCode,
  StatusCodeGetFlagBits,
  TimestampsToReturnEnum,
  uaInt32,
  Variant,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { makeOwner } from './subscriptionOwner.js'

const PUBLISHING_INTERVAL_MS = 1000
/** Sampling interval of the items unless a test needs another one. */
const SAMPLING_INTERVAL_MS = 100

const authToken = NodeId.newNumeric(0, 77)
const nodeA = NodeId.newNumeric(1, 1000)
const nodeB = NodeId.newNumeric(1, 1001)

const { Disabled, Sampling, Reporting } = MonitoringModeEnum

type ItemSettings = Partial<{
  nodeId: NodeId
  attributeId: number
  indexRange: string
  mode: MonitoringModeEnum
  timestampsToReturn: TimestampsToReturnEnum
  clientHandle: number
  samplingInterval: number
  queueSize: number
  discardOldest: boolean
}>

type Notification = { clientHandle: number; value: DataValue }

function makeHeader(): RequestHeader {
  const header = new RequestHeader()
  header.authenticationToken = authToken
  header.requestHandle = 1
  header.timeoutHint = 0
  return header
}

function makeParameters(settings: ItemSettings): MonitoringParameters {
  const { clientHandle = 1, samplingInterval = SAMPLING_INTERVAL_MS, queueSize = 10, discardOldest = true } = settings
  return Object.assign(new MonitoringParameters(), {
    clientHandle,
    samplingInterval,
    queueSize,
    discardOldest,
    filter: ExtensionObject.newEmpty(),
  })
}

/** A server with two variables, and a Session with one Subscription. */
function makeServer() {
  const addressSpace = new AddressSpace()
  const addVariable = (nodeId: NodeId, name: string) =>
    addressSpace.addVariable(nodeId, name, NodeId.newNumeric(0, 6), Variant.newFrom(uaInt32(0)))
  const [variableA, variableB] = [addVariable(nodeA, 'A'), addVariable(nodeB, 'B')]
  const manager = new SubscriptionManager(addressSpace)
  const subscriptions = new SubscriptionService(manager)
  const service = new MonitoredItemService(manager)
  const subscription = manager.createSubscription({
    owner: makeOwner(authToken),
    requestedPublishingInterval: PUBLISHING_INTERVAL_MS,
    requestedMaxKeepAliveCount: 1000,
    requestedLifetimeCount: 3000,
    maxNotificationsPerPublish: 0,
    publishingEnabled: true,
    priority: 0,
  })
  const { subscriptionId } = subscription
  const common = { requestHeader: makeHeader(), subscriptionId }

  const create = (settings: ItemSettings = {}) => {
    const { nodeId = nodeA, attributeId = AttributeId.Value, indexRange = '', mode = Reporting } = settings
    const item = Object.assign(new MonitoredItemCreateRequest(), {
      itemToMonitor: Object.assign(new ReadValueId(), {
        nodeId,
        attributeId,
        indexRange,
        dataEncoding: new QualifiedName(0, ''),
      }),
      requestedParameters: makeParameters(settings),
      monitoringMode: mode,
    })
    const request = Object.assign(new CreateMonitoredItemsRequest(), {
      ...common,
      timestampsToReturn: settings.timestampsToReturn ?? TimestampsToReturnEnum.Both,
      itemsToCreate: [item],
    })
    return service.createMonitoredItems(request, authToken).results[0]
  }

  const modify = (monitoredItemId: number, settings: ItemSettings) => {
    const item = Object.assign(new MonitoredItemModifyRequest(), {
      monitoredItemId,
      requestedParameters: makeParameters(settings),
    })
    const request = Object.assign(new ModifyMonitoredItemsRequest(), {
      ...common,
      timestampsToReturn: settings.timestampsToReturn ?? TimestampsToReturnEnum.Both,
      itemsToModify: [item],
    })
    return service.modifyMonitoredItems(request, authToken).results[0]
  }

  const setMode = (monitoringMode: MonitoringModeEnum, ...monitoredItemIds: number[]) =>
    service.setMonitoringMode(
      Object.assign(new SetMonitoringModeRequest(), { ...common, monitoringMode, monitoredItemIds }),
      authToken,
    )

  const remove = (...monitoredItemIds: number[]) =>
    service.deleteMonitoredItems(
      Object.assign(new DeleteMonitoredItemsRequest(), { ...common, monitoredItemIds }),
      authToken,
    )

  const setTriggering = (triggeringItemId: number, linksToAdd: number[], linksToRemove: number[] = []) =>
    service.setTriggering(
      Object.assign(new SetTriggeringRequest(), { ...common, triggeringItemId, linksToAdd, linksToRemove }),
      authToken,
    )

  /** Lets a publishing interval pass, and returns the notifications of its message. */
  const publish = async (): Promise<Notification[]> => {
    const request = Object.assign(new PublishRequest(), {
      requestHeader: makeHeader(),
      subscriptionAcknowledgements: [],
    })
    let response: PublishResponse | undefined
    void subscriptions.publish(request, authToken).then((result) => {
      response = result
    })
    await vi.advanceTimersByTimeAsync(PUBLISHING_INTERVAL_MS)
    // Without notifications, the request stays there, and would answer the next message.
    if (response === undefined) {
      manager.onChannelClosed(0)
      await vi.advanceTimersByTimeAsync(0)
      return []
    }
    return response.notificationMessage.notificationData.flatMap(
      ({ data }) => (data as DataChangeNotification).monitoredItems,
    )
  }

  /** Writes the values so that each is sampled on its own. */
  const change = async (variable: typeof variableA, ...values: number[]): Promise<void> => {
    for (const value of values) {
      variable.setValue(Variant.newFrom(uaInt32(value)))
      await vi.advanceTimersByTimeAsync(SAMPLING_INTERVAL_MS)
    }
  }

  return {
    addressSpace, manager, subscription, service, common, variableA, variableB,
    create, modify, setMode, remove, setTriggering, publish, change,
  }
}

const getValues = (notifications: Notification[]) => notifications.map(({ value }) => value.value?.value)
const getOverflows = (notifications: Notification[]) =>
  notifications.map(({ value }) => StatusCodeGetFlagBits(value.statusCode).Overflow)

let server: ReturnType<typeof makeServer>

beforeEach(() => {
  vi.useFakeTimers()
  server = makeServer()
})

afterEach(() => {
  server.subscription.dispose()
  vi.useRealTimers()
})

describe('the queue of a monitored item (§5.13.1.5)', () => {
  it('reports all values since the last message in their order', async () => {
    server.create()
    await server.change(server.variableA, 1, 2, 3)

    const notifications = await server.publish()

    expect(getValues(notifications)).toEqual([0, 1, 2, 3])
    expect(getOverflows(notifications)).toEqual([false, false, false, false])
  })

  it('loses the oldest values if it is full, and marks the one after them', async () => {
    server.create({ queueSize: 3, discardOldest: true })
    await server.change(server.variableA, 1, 2, 3, 4)

    const notifications = await server.publish()

    expect(getValues(notifications)).toEqual([2, 3, 4])
    expect(getOverflows(notifications)).toEqual([true, false, false])
    expect(notifications[0].value.statusCode).toBe(0x0480)
  })

  it('keeps the oldest values without discardOldest, and marks the newest', async () => {
    server.create({ queueSize: 3, discardOldest: false })
    await server.change(server.variableA, 1, 2, 3, 4)

    const notifications = await server.publish()

    expect(getValues(notifications)).toEqual([0, 1, 4])
    expect(getOverflows(notifications)).toEqual([false, false, true])
  })

  it.each([true, false])('contains the newest value, unmarked, if its size is 1 (discardOldest: %s)', async (discardOldest) => {
    server.create({ queueSize: 1, discardOldest })
    await server.change(server.variableA, 1, 2)

    const notifications = await server.publish()

    expect(getValues(notifications)).toEqual([2])
    expect(getOverflows(notifications)).toEqual([false])
  })

  it.each([
    [true, [1, 2]],
    [false, [0, 2]],
  ])('passes the SemanticsChanged bit of a lost value on (discardOldest: %s)', async (discardOldest, expected) => {
    server.create({ queueSize: 2, discardOldest })
    if (discardOldest) {
      // The first value in the queue is the one with the bit.
      await server.publish()
      server.subscription.notifySemanticChange(nodeA)
      await server.change(server.variableA, 0, 1, 2)
    } else {
      server.subscription.notifySemanticChange(nodeA)
      await server.change(server.variableA, 1, 2)
    }

    const notifications = await server.publish()

    expect(getValues(notifications)).toEqual(expected)
    const marked = notifications.map(({ value }) => StatusCodeGetFlagBits(value.statusCode).SemanticsChanged)
    expect(marked).toEqual(discardOldest ? [true, false] : [false, true])
  })
})

describe('the sampling interval (§5.13.1.2, §7.21)', () => {
  it.each([
    ['is the publishing interval for a negative number', -1, PUBLISHING_INTERVAL_MS],
    ['is the publishing interval for NaN', NaN, PUBLISHING_INTERVAL_MS],
    ['is the shortest one for 0', 0, 50],
    ['is not shorter than requested', 120.5, 121],
    ['can be longer than the publishing interval', 5000, 5000],
    ['has a maximum', 1e12, 3_600_000],
  ])('%s', (_name, samplingInterval, expected) => {
    const { monitoredItemId, revisedSamplingInterval } = server.create({ samplingInterval })
    expect(revisedSamplingInterval).toBe(expected)
    expect(server.modify(monitoredItemId, { samplingInterval }).revisedSamplingInterval).toBe(expected)
  })

  it('limits how often a value is reported', async () => {
    server.create({ samplingInterval: 3 * PUBLISHING_INTERVAL_MS })
    expect(getValues(await server.publish())).toEqual([0])

    server.variableA.setValue(Variant.newFrom(uaInt32(1)))
    expect(await server.publish()).toEqual([])
    await vi.advanceTimersByTimeAsync(PUBLISHING_INTERVAL_MS)

    expect(getValues(await server.publish())).toEqual([1])
  })

  it('stays the same if the publishing interval changes', async () => {
    const { monitoredItemId } = server.create({ samplingInterval: -1 })
    const { subscription } = server
    subscription.modify({ publishingInterval: 3000, maxKeepAliveCount: 1000, lifetimeCount: 3000 }, Infinity, 0)

    expect(subscription.getMonitoredItem(monitoredItemId)?.revisedSamplingInterval).toBe(PUBLISHING_INTERVAL_MS)
    for (const value of [1, 2]) {
      server.variableA.setValue(Variant.newFrom(uaInt32(value)))
      await vi.advanceTimersByTimeAsync(PUBLISHING_INTERVAL_MS)
    }
    expect(getValues(await server.publish())).toEqual([0, 1, 2])
  })

  it('needs no timer without items', async () => {
    const timerCount = vi.getTimerCount()
    const first = server.create().monitoredItemId
    const second = server.create({ samplingInterval: 70 }).monitoredItemId
    expect(vi.getTimerCount()).toBe(timerCount + 2)

    server.remove(first)
    server.setMode(Disabled, second)
    await vi.advanceTimersByTimeAsync(SAMPLING_INTERVAL_MS)
    expect(vi.getTimerCount()).toBe(timerCount)

    server.setMode(Reporting, second)
    expect(vi.getTimerCount()).toBe(timerCount + 1)
    server.subscription.dispose()
    expect(vi.getTimerCount()).toBe(timerCount - 1)
  })
})

describe('the monitoring mode (§5.13.1.3, §5.13.4, §7.23)', () => {
  it('Sampling queues values without reporting them until the mode is Reporting', async () => {
    const { monitoredItemId } = server.create({ mode: Sampling })
    await server.change(server.variableA, 1, 2)
    await server.publish() // The first message is empty.
    expect(await server.publish()).toEqual([])

    server.setMode(Reporting, monitoredItemId)

    expect(getValues(await server.publish())).toEqual([0, 1, 2])
  })

  it('Disabled deletes the queued values', async () => {
    const { monitoredItemId } = server.create()
    await server.change(server.variableA, 1)

    server.setMode(Disabled, monitoredItemId)
    await server.change(server.variableA, 2)

    expect(await server.publish()).toEqual([])
  })

  it('reports the first sample after Disabled, even if the value is the same', async () => {
    const { monitoredItemId } = server.create()
    expect(getValues(await server.publish())).toEqual([0])

    server.setMode(Disabled, monitoredItemId)
    server.setMode(Reporting, monitoredItemId)

    expect(getValues(await server.publish())).toEqual([0])
  })

  it('does not report a value again if the mode stays enabled', async () => {
    const { monitoredItemId } = server.create()
    await server.publish()

    server.setMode(Sampling, monitoredItemId)
    server.setMode(Reporting, monitoredItemId)

    expect(await server.publish()).toEqual([])
  })
})

describe('ModifyMonitoredItems (§5.13.3)', () => {
  it('replaces the clientHandle, also for values in the queue', async () => {
    const { monitoredItemId } = server.create({ clientHandle: 1 })

    expect(server.modify(monitoredItemId, { clientHandle: 2 }).statusCode).toBe(StatusCode.Good)

    expect((await server.publish()).map(({ clientHandle }) => clientHandle)).toEqual([2])
  })

  it.each([
    [true, [2, 3], [true, false]],
    [false, [0, 3], [false, true]],
  ])('discards what a smaller queue cannot hold (discardOldest: %s)', async (discardOldest, values, overflows) => {
    const { monitoredItemId } = server.create()
    await server.change(server.variableA, 1, 2, 3)

    server.modify(monitoredItemId, { queueSize: 2, discardOldest })

    const notifications = await server.publish()
    expect(getValues(notifications)).toEqual(values)
    expect(getOverflows(notifications)).toEqual(overflows)
  })

  it('applies the new sampling interval', async () => {
    const { monitoredItemId } = server.create({ samplingInterval: 10 * PUBLISHING_INTERVAL_MS })
    server.modify(monitoredItemId, { samplingInterval: SAMPLING_INTERVAL_MS })

    await server.change(server.variableA, 1, 2)

    expect(getValues(await server.publish())).toEqual([0, 1, 2])
  })
})

describe('timestampsToReturn (§7.39)', () => {
  it.each([
    [TimestampsToReturnEnum.Source, true, false],
    [TimestampsToReturnEnum.Server, false, true],
    [TimestampsToReturnEnum.Both, true, true],
    [TimestampsToReturnEnum.Neither, false, false],
  ])('%s is applied to the values', async (timestampsToReturn, hasSource, hasServer) => {
    const value = new DataValue(Variant.newFrom(uaInt32(1)), StatusCode.Good, new Date())
    server.addressSpace.write(nodeA, AttributeId.Value, value)
    const { monitoredItemId } = server.create({ timestampsToReturn })
    const check = ([{ value }]: Notification[]) => {
      expect(value.sourceTimestamp !== undefined).toBe(hasSource)
      expect(value.serverTimestamp !== undefined).toBe(hasServer)
    }
    check(await server.publish())

    const other = server.create({ timestampsToReturn: TimestampsToReturnEnum.Both }).monitoredItemId
    server.remove(monitoredItemId)
    server.modify(other, { timestampsToReturn })
    check(await server.publish())
  })

  it('is refused if it is invalid', () => {
    for (const timestampsToReturn of [TimestampsToReturnEnum.Invalid, 17 as TimestampsToReturnEnum]) {
      const create = Object.assign(new CreateMonitoredItemsRequest(), { ...server.common, timestampsToReturn })
      const modify = Object.assign(new ModifyMonitoredItemsRequest(), { ...server.common, timestampsToReturn })
      expect(server.service.createMonitoredItems(create, authToken).responseHeader.serviceResult)
        .toBe(StatusCode.BadTimestampsToReturnInvalid)
      expect(server.service.modifyMonitoredItems(modify, authToken).responseHeader.serviceResult)
        .toBe(StatusCode.BadTimestampsToReturnInvalid)
    }
  })
})

describe('invalid requests (§5.13.2.3, §5.13.2.4)', () => {
  it.each<[string, ItemSettings, StatusCode]>([
    ['an unknown node', { nodeId: NodeId.newNumeric(1, 4711) }, StatusCode.BadNodeIdUnknown],
    ['an unknown attribute', { attributeId: 4711 }, StatusCode.BadAttributeIdInvalid],
    ['an attribute that the node does not have', { attributeId: AttributeId.IsAbstract }, StatusCode.BadAttributeIdInvalid],
    ['an unknown mode', { mode: 17 as MonitoringModeEnum }, StatusCode.BadMonitoringModeInvalid],
    ['an invalid range', { indexRange: '3:1' }, StatusCode.BadIndexRangeInvalid],
  ])('are refused for %s', (_name, settings, expected) => {
    const result = server.create(settings)
    expect(result.statusCode).toBe(expected)
    expect(result.monitoredItemId).toBe(0)
    expect(server.subscription.monitoredItemCount).toBe(0)
  })

  it('are refused without items', () => {
    const { service, common } = server
    const timestampsToReturn = TimestampsToReturnEnum.Both
    const responses = [
      service.createMonitoredItems(
        Object.assign(new CreateMonitoredItemsRequest(), { ...common, timestampsToReturn, itemsToCreate: [] }), authToken),
      service.modifyMonitoredItems(
        Object.assign(new ModifyMonitoredItemsRequest(), { ...common, timestampsToReturn, itemsToModify: [] }), authToken),
      server.setMode(Reporting),
      server.remove(),
      server.setTriggering(server.create().monitoredItemId, []),
    ]
    expect(responses.map(({ responseHeader }) => responseHeader.serviceResult))
      .toEqual(responses.map(() => StatusCode.BadNothingToDo))
  })

  it('do not change the mode if it is unknown', () => {
    const { monitoredItemId } = server.create()
    const response = server.setMode(17 as MonitoringModeEnum, monitoredItemId)
    expect(response.responseHeader.serviceResult).toBe(StatusCode.BadMonitoringModeInvalid)
    expect(server.subscription.getMonitoredItem(monitoredItemId)?.monitoringMode).toBe(Reporting)
  })

  it('do not include ranges without data, which can get some later (§5.13.2.1)', async () => {
    expect(server.create({ indexRange: '5' }).statusCode).toBe(StatusCode.Good)
    const [{ value }] = await server.publish()
    expect(value.statusCode).toBe(StatusCode.BadIndexRangeNoData)
  })
})

describe('triggering (§5.13.1.6, §5.13.5)', () => {
  const createPair = (triggeringMode: MonitoringModeEnum, linkedMode: MonitoringModeEnum) => {
    const triggering = server.create({ nodeId: nodeA, clientHandle: 1, mode: triggeringMode }).monitoredItemId
    const linked = server.create({ nodeId: nodeB, clientHandle: 2, mode: linkedMode }).monitoredItemId
    const { responseHeader, addResults } = server.setTriggering(triggering, [linked])
    expect(responseHeader.serviceResult).toBe(StatusCode.Good)
    expect(addResults).toEqual([StatusCode.Good])
    return { triggering, linked }
  }
  const summarize = (notifications: Notification[]) =>
    notifications.map(({ clientHandle, value }) => [clientHandle, value.value?.value])

  it('reports the queued values of a sampled item only when the other item changes', async () => {
    createPair(Reporting, Sampling)
    expect(summarize(await server.publish())).toEqual([[1, 0]])
    await server.change(server.variableB, 1, 2)
    expect(await server.publish()).toEqual([])

    await server.change(server.variableA, 5)
    expect(summarize(await server.publish())).toEqual([[1, 5], [2, 0], [2, 1], [2, 2]])

    // Only once for every trigger.
    await server.change(server.variableB, 3)
    expect(await server.publish()).toEqual([])
  })

  it('does not report the triggering item if it is only sampled', async () => {
    createPair(Sampling, Sampling)
    await server.publish()
    await server.change(server.variableA, 5)
    expect(summarize(await server.publish())).toEqual([[2, 0]])
  })

  it('has no effect on an item that is reported anyway', async () => {
    createPair(Reporting, Reporting)
    expect(summarize(await server.publish())).toEqual([[1, 0], [2, 0]])
    await server.change(server.variableB, 1)
    expect(summarize(await server.publish())).toEqual([[2, 1]])
  })

  it.each([
    ['triggering', Disabled, Sampling],
    ['linked', Sampling, Disabled],
  ])('reports nothing if the %s item is disabled', async (_name, triggeringMode, linkedMode) => {
    createPair(triggeringMode, linkedMode)
    await server.publish()
    await server.change(server.variableA, 5)
    await server.change(server.variableB, 5)
    expect(await server.publish()).toEqual([])
  })

  it('keeps later values back that follow the trigger', async () => {
    createPair(Reporting, Sampling)
    await server.publish()
    await server.change(server.variableA, 5)
    await server.change(server.variableB, 1)
    expect(summarize(await server.publish())).toEqual([[1, 5], [2, 0]])
  })

  it('ends when the link is removed', async () => {
    const { triggering, linked } = createPair(Reporting, Sampling)
    await server.publish()
    expect(server.setTriggering(triggering, [], [linked, linked]).removeResults)
      .toEqual([StatusCode.Good, StatusCode.BadMonitoredItemIdInvalid])
    await server.change(server.variableA, 5)
    expect(summarize(await server.publish())).toEqual([[1, 5]])
  })

  it('removes links before it adds others', async () => {
    const { triggering, linked } = createPair(Reporting, Sampling)
    const { addResults, removeResults } = server.setTriggering(triggering, [linked], [linked])
    expect([addResults, removeResults]).toEqual([[StatusCode.Good], [StatusCode.Good]])
    await server.change(server.variableA, 5)
    expect(summarize(await server.publish())).toEqual([[1, 0], [1, 5], [2, 0]])
  })

  it('deletes the links of a deleted item', () => {
    const { triggering, linked } = createPair(Reporting, Sampling)
    server.remove(linked)
    expect(server.setTriggering(triggering, [], [linked]).removeResults).toEqual([StatusCode.BadMonitoredItemIdInvalid])
  })

  it('needs existing items', () => {
    const { monitoredItemId } = server.create()
    expect(server.setTriggering(monitoredItemId, [4711]).addResults).toEqual([StatusCode.BadMonitoredItemIdInvalid])
    expect(server.setTriggering(4711, [monitoredItemId]).responseHeader.serviceResult)
      .toBe(StatusCode.BadMonitoredItemIdInvalid)
  })
})
