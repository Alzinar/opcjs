import { afterEach, describe, expect, it } from 'vitest'
import {
  BuiltInType,
  CallMethodRequest,
  CallRequest,
  ContentFilter,
  ContentFilterElement,
  CreateMonitoredItemsRequest,
  DataChangeNotification,
  ElementOperand,
  EventFilter,
  EventFilterResult,
  EventNotificationList,
  ExtensionObject,
  FilterOperatorEnum,
  LiteralOperand,
  ModifyMonitoredItemsRequest,
  MonitoredItemCreateRequest,
  MonitoredItemModifyRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  NodeId,
  PublishRequest,
  QualifiedName,
  ReadValueId,
  RequestHeader,
  SetTriggeringRequest,
  SimpleAttributeOperand,
  StatusCode,
  Variant,
  uaDouble,
  uaInt32,
  uaUint32,
  uaInt64,
} from 'opcjs-base'
import type { CallResponse, IOpcType, PublishResponse } from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId, EventNotifierFlags } from '../src/addressSpace/node.js'
import { DataTypeIds, MethodIds, ObjectIds, ObjectTypeIds, ReferenceTypeIds } from '../src/addressSpace/wellKnownIds.js'
import type { EventDescription } from '../src/events/eventDescription.js'
import { EventDispatcher } from '../src/events/eventDispatcher.js'
import { matchesLikePattern } from '../src/events/likePattern.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { MethodService } from '../src/services/methodService.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import type { Session } from '../src/sessions/session.js'
import { EVENT_QUEUE_SIZE } from '../src/subscription/eventMonitoredItem.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import { makeOwner } from './subscriptionOwner.js'

const ns0 = (id: number): NodeId => NodeId.newNumeric(0, id)
const id = (name: string): NodeId => NodeId.newString(1, name)
const SERVER = ns0(ObjectIds.Server)
const BASE_EVENT = ns0(ObjectTypeIds.BaseEventType)
const CONDITION = ns0(ObjectTypeIds.ConditionType)
const REFRESH_START = ns0(ObjectTypeIds.RefreshStartEventType)
const REFRESH_END = ns0(ObjectTypeIds.RefreshEndEventType)
const authToken = NodeId.newNumeric(0, 77)
const session = { authenticationToken: authToken } as Session
const event: EventDescription = { message: 'hello', severity: 100 }

const managers: SubscriptionManager[] = []
afterEach(() => managers.splice(0).forEach(manager => manager.disposeAll()))

function makeStack() {
  const addressSpace = new AddressSpace()
  const manager = new SubscriptionManager(addressSpace)
  managers.push(manager)
  const dispatcher = new EventDispatcher(addressSpace, manager)
  addressSpace.wireConditionRefresh(dispatcher.refreshConditions)
  const subscribe = (maxNotificationsPerPublish = 0) =>
    manager.createSubscription({
      owner: makeOwner(authToken),
      requestedPublishingInterval: 50,
      requestedMaxKeepAliveCount: 1000,
      requestedLifetimeCount: 10_000,
      maxNotificationsPerPublish,
      publishingEnabled: true,
      priority: 0,
    })
  return {
    addressSpace,
    manager,
    dispatcher,
    subscription: subscribe(),
    subscribe,
    items: new MonitoredItemService(manager),
    publishing: new SubscriptionService(manager),
  }
}
type Stack = ReturnType<typeof makeStack>

function field(path: string, typeDefinitionId = BASE_EVENT, attributeId: number = AttributeId.Value, indexRange = '') {
  const operand = new SimpleAttributeOperand()
  operand.typeDefinitionId = typeDefinitionId
  operand.browsePath = path === '' ? [] : path.split('/').map(name => {
    const [index, custom] = name.split(':')
    return custom === undefined ? new QualifiedName(0, name) : new QualifiedName(Number(index), custom)
  })
  operand.attributeId = attributeId
  operand.indexRange = indexRange
  return operand
}

function literal(value: Parameters<typeof Variant.newFrom>[0]) {
  const operand = new LiteralOperand()
  operand.value = Variant.newFrom(value)
  return operand
}

function elementAt(index: number) {
  const operand = new ElementOperand()
  operand.index = index
  return operand
}

type Element = [FilterOperatorEnum, ...IOpcType[]]

function makeFilter(selectClauses: SimpleAttributeOperand[], where: Element[] = []): EventFilter {
  const filter = new EventFilter()
  filter.selectClauses = selectClauses
  filter.whereClause = new ContentFilter()
  filter.whereClause.elements = where.map(([operator, ...operands]) => {
    const element = new ContentFilterElement()
    element.filterOperator = operator
    element.filterOperands = operands.map(operand => ExtensionObject.newBinary(operand))
    return element
  })
  return filter
}

function makeParameters(filter?: EventFilter, discardOldest = true): MonitoringParameters {
  const parameters = new MonitoringParameters()
  parameters.clientHandle = 9
  parameters.samplingInterval = 0
  parameters.queueSize = 0
  parameters.discardOldest = discardOldest
  parameters.filter = filter ? ExtensionObject.newBinary(filter) : ExtensionObject.newEmpty()
  return parameters
}

function createItem(
  stack: Stack,
  filter?: EventFilter,
  {
    nodeId = SERVER,
    attributeId = AttributeId.EventNotifier as number,
    subscription = stack.subscription,
    discardOldest = true,
  } = {},
) {
  const item = new MonitoredItemCreateRequest()
  item.itemToMonitor = new ReadValueId()
  item.itemToMonitor.nodeId = nodeId
  item.itemToMonitor.attributeId = attributeId
  item.monitoringMode = MonitoringModeEnum.Reporting
  item.requestedParameters = makeParameters(filter, discardOldest)
  const request = new CreateMonitoredItemsRequest()
  request.requestHeader = new RequestHeader()
  request.subscriptionId = subscription.subscriptionId
  request.itemsToCreate = [item]
  return stack.items.createMonitoredItems(request, authToken).results[0]
}

function publish(stack: Stack): Promise<PublishResponse> {
  const request = new PublishRequest()
  request.requestHeader = new RequestHeader()
  request.subscriptionAcknowledgements = []
  return stack.publishing.publish(request, authToken)
}

function getEvents(response: PublishResponse): unknown[][] {
  return response.notificationMessage.notificationData
    .map(({ data }) => data)
    .filter(data => data instanceof EventNotificationList)
    .flatMap(({ events }) => events.map(({ eventFields }) => eventFields.map(({ value }) => value)))
}

/** The values of the first field in all queued events. */
function takeAll(stack: Stack): unknown[] {
  return stack.subscription
    .getEventMonitoredItems()
    .flatMap(item => item.takeNotifications(Infinity))
    .map(({ eventFields }) => eventFields[0].value)
}

describe('event subscriptions', () => {
  it('report the selected fields of an event with their types', async () => {
    const stack = makeStack()
    const names = ['EventId', 'EventType', 'SourceNode', 'SourceName', 'Time', 'ReceiveTime', 'Message', 'Severity']
    const created = createItem(stack, makeFilter(names.map(name => field(name))))
    expect(created).toMatchObject({
      statusCode: StatusCode.Good,
      revisedSamplingInterval: 0,
      revisedQueueSize: EVENT_QUEUE_SIZE,
    })
    expect((created.filterResult.data as EventFilterResult).selectClauseResults).toEqual(names.map(() => StatusCode.Good))

    const eventId = stack.dispatcher.raise(event)
    const response = await publish(stack)
    const [list] = response.notificationMessage.notificationData.map(({ data }) => data as EventNotificationList)
    expect(list.events[0].clientHandle).toBe(9)
    expect(list.events[0].eventFields.map(({ type }) => type)).toEqual([15, 17, 17, 12, 13, 13, 21, 5])
    const [[id_, type, source, sourceName, , , message, severity]] = getEvents(response)
    expect([id_, type, source, sourceName, severity]).toEqual([eventId, BASE_EVENT, SERVER, 'Server', 100])
    expect(message).toMatchObject({ text: 'hello' })
  })

  it('are sent together with data changes', async () => {
    const stack = makeStack()
    const variableId = id('Variable')
    stack.addressSpace.addVariable(variableId, 'Variable', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(1)))
    createItem(stack, undefined, { nodeId: variableId, attributeId: AttributeId.Value })
    createItem(stack, makeFilter([field('Severity')]))
    stack.dispatcher.raise(event)

    const { notificationData } = (await publish(stack)).notificationMessage
    expect(notificationData.map(({ data }) => data?.constructor)).toEqual([DataChangeNotification, EventNotificationList])
  })

  it('keep what does not fit into a message for the next one', async () => {
    const stack = makeStack()
    stack.manager.deleteSubscription(stack.subscription.subscriptionId)
    createItem(stack, makeFilter([field('Severity')]), { subscription: stack.subscribe(2) })
    for (const severity of [1, 2, 3]) {
      stack.dispatcher.raise({ message: '', severity })
    }

    const [first, second] = [await publish(stack), await publish(stack)]
    expect([getEvents(first), first.moreNotifications]).toEqual([[[1], [2]], true])
    expect([getEvents(second), second.moreNotifications]).toEqual([[[3]], false])
  })

  it('answer a waiting publish request with the next tick', async () => {
    const stack = makeStack()
    createItem(stack, makeFilter([field('Severity')]))
    const response = publish(stack)
    stack.dispatcher.raise(event)

    expect(getEvents(await response)).toEqual([[100]])
  })

  it('only report events of the monitored notifier and what is below it', () => {
    const stack = makeStack()
    const { addressSpace, dispatcher } = stack
    for (const name of ['Area', 'Machine', 'Other']) {
      addressSpace.addObject(id(name), name, undefined, undefined, EventNotifierFlags.SubscribeToEvents)
    }
    addressSpace.addVariable(id('Sensor'), 'Sensor', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(1)))
    addressSpace.addReference(id('Area'), ns0(ReferenceTypeIds.HasNotifier), id('Machine'))
    addressSpace.addReference(id('Machine'), ns0(ReferenceTypeIds.HasEventSource), id('Sensor'))
    createItem(stack, makeFilter([field('SourceName')]), { nodeId: id('Area') })

    for (const name of ['Area', 'Machine', 'Sensor', 'Other']) {
      dispatcher.raise({ ...event, sourceNode: id(name) })
    }
    dispatcher.raise(event)
    expect(takeAll(stack)).toEqual(['Area', 'Machine', 'Sensor'])
  })

  it('are refused without a filter, for other nodes than notifiers, and event filters for other attributes', () => {
    const stack = makeStack()
    const filter = makeFilter([field('Severity')])
    const statusOf = (...args: [EventFilter?, Parameters<typeof createItem>[2]?]) => createItem(stack, ...args).statusCode

    expect(statusOf()).toBe(StatusCode.BadMonitoredItemFilterInvalid)
    expect(statusOf(filter, { nodeId: id('Unknown') })).toBe(StatusCode.BadNodeIdUnknown)
    expect(statusOf(filter, { nodeId: ns0(ObjectIds.ObjectsFolder) })).toBe(StatusCode.BadNotSupported)
    expect(statusOf(filter, { nodeId: ns0(ObjectIds.Server_ServiceLevel) })).toBe(StatusCode.BadAttributeIdInvalid)
    expect(statusOf(filter, { nodeId: ns0(ObjectIds.Server_ServiceLevel), attributeId: AttributeId.Value })).toBe(
      StatusCode.BadFilterNotAllowed,
    )
    expect(stack.subscription.monitoredItemCount).toBe(0)
  })

  it('can get another filter, which has to be valid', () => {
    const stack = makeStack()
    const { monitoredItemId } = createItem(stack, makeFilter([field('Severity')]))
    const modify = (filter: EventFilter) => {
      const item = new MonitoredItemModifyRequest()
      item.monitoredItemId = monitoredItemId
      item.requestedParameters = makeParameters(filter)
      const request = new ModifyMonitoredItemsRequest()
      request.requestHeader = new RequestHeader()
      request.subscriptionId = stack.subscription.subscriptionId
      request.itemsToModify = [item]
      return stack.items.modifyMonitoredItems(request, authToken).results[0].statusCode
    }

    expect(modify(makeFilter([field('Unknown')]))).toBe(StatusCode.BadMonitoredItemFilterInvalid)
    stack.dispatcher.raise(event)
    expect(modify(makeFilter([field('SourceName')]))).toBe(StatusCode.Good)
    stack.dispatcher.raise(event)
    expect(takeAll(stack)).toEqual([100, 'Server'])
  })

  it('discard events while disabled and hold them while sampling', () => {
    const stack = makeStack()
    const { monitoredItemId } = createItem(stack, makeFilter([field('Severity')]))
    const setMode = (mode: MonitoringModeEnum) => stack.subscription.setMonitoringMode([monitoredItemId], mode)

    stack.dispatcher.raise(event)
    setMode(MonitoringModeEnum.Disabled)
    stack.dispatcher.raise(event)
    setMode(MonitoringModeEnum.Sampling)
    stack.dispatcher.raise({ ...event, severity: 7 })
    expect(takeAll(stack)).toEqual([])
    setMode(MonitoringModeEnum.Reporting)
    expect(takeAll(stack)).toEqual([7])
  })
})

describe('triggering with events (OPC 10000-4 §5.13.1.6)', () => {
  const link = (stack: Stack, triggeringItemId: number, linkedId: number) => {
    const request = new SetTriggeringRequest()
    request.requestHeader = new RequestHeader()
    request.subscriptionId = stack.subscription.subscriptionId
    request.triggeringItemId = triggeringItemId
    request.linksToAdd = [linkedId]
    expect(stack.items.setTriggering(request, authToken).addResults).toEqual([StatusCode.Good])
  }

  it('reports the value of a sampled item when an event occurs', async () => {
    const stack = makeStack()
    const variableId = id('Variable')
    stack.addressSpace.addVariable(variableId, 'Variable', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(1)))
    const sampled = createItem(stack, undefined, { nodeId: variableId, attributeId: AttributeId.Value }).monitoredItemId
    stack.subscription.setMonitoringMode([sampled], MonitoringModeEnum.Sampling)
    link(stack, createItem(stack, makeFilter([field('Severity')])).monitoredItemId, sampled)
    expect((await publish(stack)).notificationMessage.notificationData).toEqual([])

    stack.dispatcher.raise(event)

    const { notificationData } = (await publish(stack)).notificationMessage
    expect(notificationData.map(({ data }) => data?.constructor)).toEqual([DataChangeNotification, EventNotificationList])
  })

  it('reports the events that a sampled item holds, but not later ones', () => {
    const stack = makeStack()
    const triggering = createItem(stack, makeFilter([field('Message')], [
      [FilterOperatorEnum.Equals, field('Severity'), literal(uaInt32(900))],
    ])).monitoredItemId
    const sampled = createItem(stack, makeFilter([field('Severity')])).monitoredItemId
    stack.subscription.setMonitoringMode([triggering, sampled], MonitoringModeEnum.Sampling)
    link(stack, triggering, sampled)
    const raise = (severity: number) => stack.dispatcher.raise({ message: '', severity })

    raise(1)
    expect(takeAll(stack)).toEqual([])
    raise(900)
    raise(2)
    expect(takeAll(stack)).toEqual([1, 900])
    expect(takeAll(stack)).toEqual([])
  })
})

describe('a full event queue', () => {
  const overflow = ns0(ObjectTypeIds.EventQueueOverflowEventType)
  const run = (discardOldest: boolean, description: EventDescription = event) => {
    const stack = makeStack()
    // The where clause must not hold back the overflow event.
    const where: Element[] = [[FilterOperatorEnum.Not, elementAt(1)], [FilterOperatorEnum.OfType, literal(overflow)]]
    createItem(stack, makeFilter([field('EventType'), field('Severity')], where), { discardOldest })
    for (let index = 0; index < EVENT_QUEUE_SIZE + 2; index++) {
      stack.dispatcher.raise({ ...description, severity: 1 + (index % 1000) })
    }
    const [item] = stack.subscription.getEventMonitoredItems()
    return { item, taken: item.takeNotifications(Infinity).map(({ eventFields }) => eventFields.map(({ value }) => value)) }
  }

  it('loses the oldest events and reports that first', () => {
    const { taken } = run(true)

    expect(taken).toHaveLength(EVENT_QUEUE_SIZE + 1)
    expect(taken[0][0]).toEqual(overflow)
    expect(taken[1][1]).toBe(3)
  })

  it('replaces the newest event and reports that last', () => {
    const { taken } = run(false)

    expect(taken[0][1]).toBe(1)
    expect(taken.at(-2)?.[1]).toBe(2)
    expect(taken.at(-1)?.[0]).toEqual(overflow)
  })

  it('asks the client for a refresh if conditions were lost', () => {
    const condition = { conditionId: id('Alarm'), conditionName: 'Alarm', isRetained: true }
    const { item } = run(true, { ...event, eventType: CONDITION, condition })

    const [required] = item.takeNotifications(Infinity)
    expect(required.eventFields[0].value).toEqual(ns0(ObjectTypeIds.RefreshRequiredEventType))
    expect(item.hasPendingNotifications()).toBe(false)
  })
})

describe('select clauses', () => {
  it('get a result each, and invalid ones a null value', () => {
    const stack = makeStack()
    const result = createItem(
      stack,
      makeFilter([
        field('Severity'),
        field('Unknown'),
        field('Severity', ns0(ObjectTypeIds.FolderType)),
        field('Severity', BASE_EVENT, AttributeId.DataType),
        field('Severity', BASE_EVENT, AttributeId.Value, '0'),
        field('SourceName', BASE_EVENT, AttributeId.Value, 'x'),
        field('SourceName', BASE_EVENT, AttributeId.Value, '0:2'),
        field('Retain'),
        field('SourceName', CONDITION),
      ]),
    )
    expect((result.filterResult.data as EventFilterResult).selectClauseResults).toEqual([
      StatusCode.Good,
      StatusCode.BadNodeIdUnknown,
      StatusCode.BadTypeDefinitionInvalid,
      StatusCode.BadAttributeIdInvalid,
      StatusCode.BadTypeMismatch,
      StatusCode.BadIndexRangeInvalid,
      StatusCode.Good,
      StatusCode.Good,
      StatusCode.Good,
    ])

    stack.dispatcher.raise(event)
    const [{ eventFields }] = stack.subscription.getEventMonitoredItems()[0].takeNotifications(1)
    expect(eventFields.map(({ value }) => value)).toEqual([100, ...Array(5).fill(undefined), 'Ser', undefined, undefined])
    expect(eventFields[1].type).toBe(BuiltInType.Null)
  })

  it('need a valid one', () => {
    const stack = makeStack()
    expect(createItem(stack, makeFilter([])).statusCode).toBe(StatusCode.BadMonitoredItemFilterInvalid)
    expect(createItem(stack, makeFilter([field('Unknown')])).statusCode).toBe(StatusCode.BadMonitoredItemFilterInvalid)
  })
})

describe('where clauses', () => {
  const { Equals, GreaterThan, LessThan, Like, Not, Between, InList, And, Or, IsNull, OfType, BitwiseAnd } = FilterOperatorEnum
  const passes = (where: Element[], description = event): boolean => {
    const stack = makeStack()
    expect(createItem(stack, makeFilter([field('Severity')], where)).statusCode).toBe(StatusCode.Good)
    stack.dispatcher.raise(description)
    return takeAll(stack).length === 1
  }

  it.each<[string, boolean, Element[]]>([
    ['equal numbers of different types', true, [[Equals, field('Severity'), literal(uaInt64(100n))]]],
    ['a number and its text', true, [[Equals, field('Severity'), literal('100')]]],
    ['another number', false, [[Equals, field('Severity'), literal(uaInt32(-100))]]],
    ['a larger number', true, [[GreaterThan, field('Severity'), literal(uaDouble(99.5))]]],
    ['a negative number that is not smaller', false, [[LessThan, literal(uaInt32(-1)), literal(uaInt64(-5n))]]],
    ['a text that has no order', false, [[GreaterThan, field('SourceName'), literal('A')]]],
    ['a text like a pattern', true, [[Like, field('Message'), literal('h%o')]]],
    ['a range', true, [[Between, field('Severity'), literal(uaInt32(100)), literal(uaInt32(200))]]],
    ['a list', true, [[InList, field('Severity'), literal(uaInt32(1)), literal(uaInt32(100))]]],
    ['a NodeId', true, [[Equals, field('SourceNode'), literal(SERVER)]]],
    ['a missing field', true, [[IsNull, field('Retain')]]],
    ['a comparison with a missing field', false, [[Equals, field('Retain'), literal(false)]]],
    ['the opposite of an unknown result', false, [[Not, elementAt(1)], [Equals, field('Retain'), literal(true)]]],
    ['the type or a subtype', true, [[OfType, literal(BASE_EVENT)]]],
    ['another type', false, [[OfType, literal(CONDITION)]]],
    [
      'true and unknown',
      false,
      [[And, elementAt(1), elementAt(2)], [Equals, field('Severity'), literal(uaInt32(100))], [Equals, field('Retain'), literal(true)]],
    ],
    [
      'true or unknown',
      true,
      [[Or, elementAt(1), elementAt(2)], [Equals, field('Severity'), literal(uaInt32(100))], [Equals, field('Retain'), literal(true)]],
    ],
    [
      'single bits',
      true,
      [[Equals, elementAt(1), literal(uaInt32(4))], [BitwiseAnd, field('Severity'), literal(uaInt32(4))]],
    ],
  ])('compare %s (%s)', (_, expected, where) => {
    expect(passes(where)).toBe(expected)
  })

  it.each<[string, Element[], StatusCode, StatusCode[]]>([
    ['an unknown operator', [[99 as FilterOperatorEnum]], StatusCode.BadFilterOperatorInvalid, []],
    ['InView', [[FilterOperatorEnum.InView, literal(SERVER)]], StatusCode.BadFilterOperatorUnsupported, []],
    ['a missing operand', [[Equals, field('Severity')]], StatusCode.BadFilterOperandCountMismatch, []],
    ['an additional operand', [[Not, literal(true), literal(true)]], StatusCode.BadFilterOperandCountMismatch, []],
    ['a loop', [[Not, elementAt(0)]], StatusCode.BadFilterOperandInvalid, [StatusCode.BadFilterElementInvalid]],
    ['a missing element', [[Not, elementAt(1)]], StatusCode.BadFilterOperandInvalid, [StatusCode.BadFilterElementInvalid]],
    [
      'an unknown field',
      [[Equals, field('Unknown'), literal(true)]],
      StatusCode.BadFilterOperandInvalid,
      [StatusCode.BadNodeIdUnknown, StatusCode.Good],
    ],
  ])('are refused with %s', (_, where, statusCode, operandStatusCodes) => {
    const { statusCode: result, filterResult } = createItem(makeStack(), makeFilter([field('Severity')], where))

    expect(result).toBe(StatusCode.BadMonitoredItemFilterInvalid)
    expect((filterResult.data as EventFilterResult).whereClauseResult.elementResults).toMatchObject([
      { statusCode, operandStatusCodes },
    ])
  })
})

describe('matchesLikePattern', () => {
  it.each([
    ['main menu', 'main%', true],
    ['the main', 'main%', false],
    ['content', '%en%', true],
    ['would', '_ould', true],
    ['ould', '_ould', false],
    ['abc4', 'abc[13-68]', true],
    ['abc2', 'abc[13-68]', false],
    ['ABC2', 'ABC[^13-5]', true],
    ['ABC4', 'ABC[^13-5]', false],
    ['5%', '5[%]', true],
    ['5x', '5\\%', false],
    ['5%', '5\\%', true],
    ['a.c', 'a.c', true],
    ['abc', 'a.c', false],
    ['aXbXc', 'a%b%c', true],
    ['', '%', true],
    ['', '', true],
    ['a', '', false],
    ['[', '[', true],
  ])('%s like %s is %s', (text, pattern, expected) => {
    expect(matchesLikePattern(text, pattern)).toBe(expected)
  })

  it('does not take exponential time', () => {
    expect(matchesLikePattern('a'.repeat(5000), `${'%a'.repeat(30)}b`)).toBe(false)
  })
})

describe('raising events', () => {
  it('supports own types with fields', () => {
    const stack = makeStack()
    const type = id('BatchEventType')
    stack.addressSpace.addEventType(type, 'BatchEventType', BASE_EVENT, { BatchId: { dataType: ns0(DataTypeIds.String) } })
    createItem(stack, makeFilter([field('1:BatchId')], [[FilterOperatorEnum.OfType, literal(type)]]))

    stack.dispatcher.raise(event)
    stack.dispatcher.raise({ ...event, eventType: type, fields: { '1:BatchId': Variant.newFrom('B7') } })
    expect(takeAll(stack)).toEqual(['B7'])
  })

  it.each<[string, Partial<EventDescription>]>([
    ['an integer from 1 to 1000', { severity: 0 }],
    ['not a type of Event', { eventType: ns0(ObjectTypeIds.FolderType) }],
    ['have no field', { fields: { Unknown: Variant.newFrom(true) } }],
    ['cannot be set', { fields: { EventId: Variant.newFrom('x') } }],
    ['does not have the type', { fields: { ConditionClassName: Variant.newFrom('x') } }],
    ['needs a condition', { eventType: CONDITION }],
  ])('fails if the event is wrong: %s', (message, change) => {
    expect(() => makeStack().dispatcher.raise({ ...event, ...change })).toThrow(message)
  })

  it('is only possible while the server is running', () => {
    expect(() => new OpcUaServer({ productName: 'x', company: 'x' }).raiseEvent(event)).toThrow('running')
  })
})

describe('ConditionRefresh', () => {
  const alarm = (name: string, isRetained: boolean, branchId?: NodeId): EventDescription => ({
    message: name,
    severity: 500,
    eventType: CONDITION,
    condition: { conditionId: id(name), conditionName: name, isRetained, branchId },
  })
  const refresh = async (stack: Stack, subscriptionId: number, itemId?: number, caller = session) => {
    const call = new CallMethodRequest()
    call.objectId = CONDITION
    call.methodId = ns0(
      itemId === undefined ? MethodIds.ConditionType_ConditionRefresh : MethodIds.ConditionType_ConditionRefresh2,
    )
    call.inputArguments = [subscriptionId, ...(itemId === undefined ? [] : [itemId])].map(value =>
      Variant.newFrom(uaUint32(value)),
    )
    const request = new CallRequest()
    request.methodsToCall = [call]
    const response = await new MethodService(stack.addressSpace).call(request, caller)
    return (response as CallResponse).results[0].statusCode
  }

  it('sends the retained conditions with their original EventId between a start and an end event', async () => {
    const stack = makeStack()
    const { subscriptionId } = stack.subscription
    const branch = stack.dispatcher.raise(alarm('A', true, id('Branch')))
    stack.dispatcher.raise(alarm('A', true))
    stack.dispatcher.raise(alarm('B', true))
    stack.dispatcher.raise(alarm('B', false))
    const current = stack.dispatcher.raise(alarm('A', true))
    createItem(stack, makeFilter([field('EventType'), field('EventId'), field('', CONDITION, AttributeId.NodeId)]))

    expect(await refresh(stack, subscriptionId)).toBe(StatusCode.Good)
    const events = getEvents(await publish(stack))
    expect(events.map(([type]) => type)).toEqual([REFRESH_START, CONDITION, CONDITION, REFRESH_END])
    expect(events.slice(1, 3).map(([, eventId]) => eventId)).toEqual([branch, current])
    expect(events[1][2]).toEqual(id('A'))
  })

  it('applies the filter to conditions, but not to the start and end events', async () => {
    const stack = makeStack()
    stack.dispatcher.raise(alarm('A', true))
    const where: Element[] = [[FilterOperatorEnum.GreaterThan, field('Severity'), literal(uaInt32(900))]]
    createItem(stack, makeFilter([field('EventType')], where))

    await refresh(stack, stack.subscription.subscriptionId)
    expect(takeAll(stack)).toEqual([REFRESH_START, REFRESH_END])
  })

  it('refreshes all event items with the same EventIds, and ConditionRefresh2 only one', async () => {
    const stack = makeStack()
    const { subscriptionId } = stack.subscription
    const filter = makeFilter([field('EventId')])
    createItem(stack, filter)
    const { monitoredItemId } = createItem(stack, filter)

    await refresh(stack, subscriptionId)
    const [first, second] = stack.subscription.getEventMonitoredItems().map(item => item.takeNotifications(Infinity))
    expect(first).toHaveLength(2)
    expect(second).toEqual(first)

    expect(await refresh(stack, subscriptionId, monitoredItemId)).toBe(StatusCode.Good)
    const counts = stack.subscription.getEventMonitoredItems().map(item => item.takeNotifications(Infinity).length)
    expect(counts).toEqual([0, 2])
  })

  it('is refused for unknown or foreign subscriptions and items, and without event items', async () => {
    const stack = makeStack()
    const { subscriptionId } = stack.subscription
    expect(await refresh(stack, 999)).toBe(StatusCode.BadSubscriptionIdInvalid)
    expect(await refresh(stack, subscriptionId)).toBe(StatusCode.BadNothingToDo)
    createItem(stack, makeFilter([field('EventId')]))
    expect(await refresh(stack, subscriptionId, 999)).toBe(StatusCode.BadMonitoredItemIdInvalid)
    const other = { authenticationToken: NodeId.newNumeric(0, 78) } as Session
    expect(await refresh(stack, subscriptionId, undefined, other)).toBe(StatusCode.BadUserAccessDenied)
    expect(takeAll(stack)).toEqual([])
  })
})
