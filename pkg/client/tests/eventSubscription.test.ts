import { describe, expect, it, vi } from 'vitest'

import {
  ChannelSecurity,
  CreateMonitoredItemsRequest,
  CreateMonitoredItemsResponse,
  CreateSubscriptionRequest,
  CreateSubscriptionResponse,
  DeleteSubscriptionsRequest,
  DeleteSubscriptionsResponse,
  EventFieldList,
  EventFilter,
  EventNotificationList,
  ExtensionObject,
  MessageSecurityModeEnum,
  NodeId,
  PublishResponse,
  ReadRequest,
  ReadResponse,
  uaInt32,
  Variant,
  type IOpcType,
  type ISecureChannel,
} from 'opcjs-base'

import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import type { Subscription } from '../src/subscription/subscription.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import { SubscriptionHandler } from '../src/subscription/subscriptionHandler.js'
import { UserIdentity } from '../src/userIdentity.js'

const good = 0

const createChannel = (
  publishResponse?: PublishResponse | PublishResponse[],
  monitoredStatus: number | number[] = good,
): { channel: ISecureChannel; requests: IOpcType[] } => {
  const requests: IOpcType[] = []
  let nextSubscriptionId = 41
  const monitoredStatuses = Array.isArray(monitoredStatus)
    ? [...monitoredStatus]
    : [monitoredStatus]
  const publishResponses = publishResponse === undefined
    ? []
    : Array.isArray(publishResponse)
      ? [...publishResponse]
      : [publishResponse]
  const channel: ISecureChannel = {
    getSecurityPolicy: () => 'None',
    getSecurity: () => ChannelSecurity.none,
    getSecurityMode: () => MessageSecurityModeEnum.None,
    getEndpointUrl: () => 'opc.test',
    issueServiceRequest: async (request) => {
      requests.push(request)

      if (request instanceof CreateSubscriptionRequest) {
        const response = new CreateSubscriptionResponse()
        response.subscriptionId = nextSubscriptionId++
        response.revisedPublishingInterval = 250
        response.revisedLifetimeCount = 360
        response.revisedMaxKeepAliveCount = 60
        response.responseHeader = { serviceResult: good } as CreateSubscriptionResponse['responseHeader']
        return response
      }

      if (request instanceof CreateMonitoredItemsRequest) {
        const response = new CreateMonitoredItemsResponse()
        response.results = [{
          statusCode: monitoredStatuses.shift() ?? good,
        }] as CreateMonitoredItemsResponse['results']
        response.responseHeader = { serviceResult: good } as CreateMonitoredItemsResponse['responseHeader']
        return response
      }

      if (request instanceof DeleteSubscriptionsRequest) {
        const response = new DeleteSubscriptionsResponse()
        response.results = request.subscriptionIds.map(() => good)
        response.responseHeader = { serviceResult: good } as DeleteSubscriptionsResponse['responseHeader']
        return response
      }

      if (request instanceof ReadRequest) {
        const response = new ReadResponse()
        response.results = []
        response.responseHeader = { serviceResult: good } as ReadResponse['responseHeader']
        return response
      }

      if (publishResponses.length > 0) {
        const response = publishResponses.shift()
        if (response !== undefined) return response
      }
      return new Promise<PublishResponse>(() => undefined)
    },
  }

  return { channel, requests }
}

describe('SubscriptionHandler event subscriptions', () => {
  it('creates event monitored items with the default ordered field selection', async () => {
    const { channel, requests } = createChannel()
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )
    const notifierId = NodeId.newNumeric(2, 500)

    const subscription = await handler.subscribeEvent([notifierId], vi.fn())

    expect(subscription.subscriptionId).toBe(41)
    expect(subscription.revisedPublishingInterval).toBe(250)
    expect(subscription.revisedLifetimeCount).toBe(360)
    expect(subscription.revisedMaxKeepAliveCount).toBe(60)

    const request = requests.find((item) => item instanceof CreateMonitoredItemsRequest)
    expect(request).toBeInstanceOf(CreateMonitoredItemsRequest)
    const item = (request as CreateMonitoredItemsRequest).itemsToCreate[0]
    expect(item.itemToMonitor.attributeId).toBe(12)
    expect(item.itemToMonitor.nodeId).toEqual(notifierId)
    expect(item.requestedParameters.samplingInterval).toBe(0)

    const filter = item.requestedParameters.filter.data
    expect(filter).toBeInstanceOf(EventFilter)
    expect((filter as EventFilter).selectClauses.map((clause) =>
      clause.browsePath.map((element) => element.name),
    )).toEqual([
      ['EventId'],
      ['EventType'],
      ['SourceNode'],
      ['SourceName'],
      ['Time'],
      ['ReceiveTime'],
      ['Message'],
      ['Severity'],
    ])
  })

  it('rejects an empty event node list before creating a subscription', async () => {
    const { channel, requests } = createChannel()
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )

    await expect(handler.subscribeEvent([], vi.fn())).rejects.toThrow(
      'Cannot subscribe to events without EventNotifier NodeIds',
    )
    expect(requests).toHaveLength(0)
  })

  it('delivers event fields in server order with the source notifier id', async () => {
    const eventFields = [Variant.newFrom(uaInt32(12)), Variant.newFrom('alarm')]
    const event = new EventFieldList()
    event.clientHandle = 0
    event.eventFields = eventFields
    const notification = new EventNotificationList()
    notification.events = [event]
    const response = new PublishResponse()
    response.subscriptionId = 41
    response.availableSequenceNumbers = []
    response.moreNotifications = false
    response.notificationMessage = {
      sequenceNumber: 7,
      notificationData: [
        new ExtensionObject(NodeId.newNumeric(0, 916), 1, notification),
      ],
    } as PublishResponse['notificationMessage']

    const { channel } = createChannel(response)
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )
    const notifierId = NodeId.newNumeric(2, 500)
    const callback = vi.fn()

    await handler.subscribeEvent([notifierId], callback)

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith([
        { id: notifierId, eventFields },
      ])
    })
  })

  describe('Client event subscriptions', () => {
    it('rejects when the client is not connected', async () => {
      const client = new Client(
        'opc.test',
        ConfigurationClient.getSimple('event-test', 'test'),
        UserIdentity.newAnonymous(),
      )

      await expect(
        client.subscribeEvent([NodeId.newNumeric(2, 500)], vi.fn()),
      ).rejects.toThrow('Client is not connected')
    })

    it('delegates subscribeEvent and waits for monitored items', async () => {
      const client = new Client(
        'opc.test',
        ConfigurationClient.getSimple('event-test', 'test'),
        UserIdentity.newAnonymous(),
      )
      const subscribeEvent = vi.fn().mockResolvedValue(undefined)
      Object.assign(client, { attributeService: {}, subscriptionHandler: { subscribeEvent } })
      const ids = [NodeId.newNumeric(2, 500)]
      const callback = vi.fn()

      await client.subscribeEvent(ids, callback, {
        requestedPublishingInterval: 250,
      })

      expect(subscribeEvent).toHaveBeenCalledWith(
        ids,
        callback,
        { requestedPublishingInterval: 250 },
      )
    })

    it('returns subscriptions from the value and event public methods', async () => {
      const client = new Client(
        'opc.test',
        ConfigurationClient.getSimple('event-test', 'test'),
        UserIdentity.newAnonymous(),
      )
      const valueSubscription = { subscriptionId: 1 } as Subscription
      const eventSubscription = { subscriptionId: 2 } as Subscription
      Object.assign(client, {
        attributeService: {},
        subscriptionHandler: {
          subscribe: vi.fn().mockResolvedValue(valueSubscription),
          subscribeEvent: vi.fn().mockResolvedValue(eventSubscription),
        },
      })

      await expect(
        client.subscribe([NodeId.newNumeric(2, 500)], vi.fn()),
      ).resolves.toBe(valueSubscription)
      await expect(
        client.subscribeEvent([NodeId.newNumeric(2, 501)], vi.fn()),
      ).resolves.toBe(eventSubscription)
    })
  })

  it('uses a caller supplied event filter with its binary encoding id', async () => {
    const { channel, requests } = createChannel()
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )
    const customFilter = new EventFilter()
    customFilter.selectClauses = []

    await handler.subscribeEvent(
      [NodeId.newNumeric(2, 500)],
      vi.fn(),
      { eventFilter: customFilter },
    )

    const request = requests.find((item) => item instanceof CreateMonitoredItemsRequest)
    const filter = (request as CreateMonitoredItemsRequest)
      .itemsToCreate[0]
      .requestedParameters
      .filter
    expect(filter.typeId).toEqual(NodeId.newNumeric(0, 727))
    expect(filter.data).toBe(customFilter)
  })

  it('cleans up a subscription when monitored item creation fails', async () => {
    const badFilter = 0x80470000
    const { channel, requests } = createChannel(undefined, [badFilter, good])
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )

    await expect(
      handler.subscribeEvent([NodeId.newNumeric(2, 500)], vi.fn()),
    ).rejects.toThrow('BadEventFilterInvalid')
    await expect(
      handler.subscribeEvent([NodeId.newNumeric(2, 501)], vi.fn()),
    ).resolves.toHaveProperty('subscriptionId', 42)
    expect(requests.filter((request) =>
      request instanceof DeleteSubscriptionsRequest,
    )).toHaveLength(1)
  })

  it('delivers all events from a notification list in one callback', async () => {
    const firstFields = [Variant.newFrom('first')]
    const secondFields = [Variant.newFrom('second')]
    const firstEvent = new EventFieldList()
    firstEvent.clientHandle = 0
    firstEvent.eventFields = firstFields
    const secondEvent = new EventFieldList()
    secondEvent.clientHandle = 1
    secondEvent.eventFields = secondFields
    const notification = new EventNotificationList()
    notification.events = [firstEvent, secondEvent]
    const response = new PublishResponse()
    response.subscriptionId = 41
    response.availableSequenceNumbers = []
    response.moreNotifications = false
    response.notificationMessage = {
      sequenceNumber: 7,
      notificationData: [new ExtensionObject(NodeId.newNumeric(0, 916), 1, notification)],
    } as PublishResponse['notificationMessage']

    const { channel } = createChannel(response)
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )
    const ids = [NodeId.newNumeric(2, 500), NodeId.newNumeric(2, 501)]
    const callback = vi.fn()

    await handler.subscribeEvent(ids, callback)

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback).toHaveBeenCalledWith([
        { id: ids[0], eventFields: firstFields },
        { id: ids[1], eventFields: secondFields },
      ])
    })
  })

  it('keeps value monitoring active after deleting a concurrent event subscription', async () => {
    const { channel } = createChannel()
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )

    const events = await handler.subscribeEvent([NodeId.newNumeric(2, 500)], vi.fn())
    const values = await handler.subscribe([NodeId.newNumeric(2, 501)], vi.fn())
    await events.delete()
    expect(handler.hasActiveSubscription()).toBe(true)
    await values.delete()
    expect(handler.hasActiveSubscription()).toBe(false)
  })

  it('continues publishing when an event callback throws', async () => {
    const responses = [7, 8].map((sequenceNumber) => {
      const event = new EventFieldList()
      event.clientHandle = 0
      event.eventFields = [Variant.newFrom(sequenceNumber.toString())]
      const notification = new EventNotificationList()
      notification.events = [event]
      const response = new PublishResponse()
      response.subscriptionId = 41
      response.availableSequenceNumbers = []
      response.moreNotifications = true
      response.notificationMessage = {
        sequenceNumber,
        notificationData: [new ExtensionObject(NodeId.newNumeric(0, 916), 1, notification)],
      } as PublishResponse['notificationMessage']
      return response
    })
    const { channel } = createChannel(responses)
    const handler = new SubscriptionHandler(
      new SubscriptionService(NodeId.newNumeric(0, 1), channel),
      new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    )
    const callback = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('consumer failed')
      })
      .mockImplementation(() => undefined)

    await handler.subscribeEvent([NodeId.newNumeric(2, 500)], callback)

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledTimes(2)
    })
  })
})
