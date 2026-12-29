/**
 * Unit tests for the publishing of Subscriptions: the state table of OPC 10000-4 §5.14.1.2, and the
 * parameters and results of the services that belong to it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CreateMonitoredItemsRequest,
  CreateSubscriptionRequest,
  type DataChangeNotification,
  DeleteSubscriptionsRequest,
  ExtensionObject,
  ModifySubscriptionRequest,
  MonitoredItemCreateRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  NodeId,
  PublishRequest,
  type PublishResponse,
  QualifiedName,
  ReadValueId,
  RepublishRequest,
  RequestHeader,
  SetPublishingModeRequest,
  StatusChangeNotification,
  StatusCode,
  SubscriptionAcknowledgement,
  TimestampsToReturnEnum,
  uaInt32,
  Variant,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import type { Session } from '../src/sessions/session.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { makeOwner } from './subscriptionOwner.js'

const INTERVAL_MS = 100
const OLD_CHANNEL = 1
const NEW_CHANNEL = 2

const authToken = NodeId.newNumeric(0, 77)
const nodeId = NodeId.newNumeric(1, 1000)

type SubscriptionSettings = Partial<{
  requestedPublishingInterval: number
  requestedMaxKeepAliveCount: number
  requestedLifetimeCount: number
  maxNotificationsPerPublish: number
  publishingEnabled: boolean
  priority: number
}>

/** A Publish request, and its response once there is one. */
type Publishing = { response?: PublishResponse }

function makeHeader(timeoutHint = 0): RequestHeader {
  const header = new RequestHeader()
  header.authenticationToken = authToken
  header.requestHandle = 1
  header.timestamp = new Date()
  header.timeoutHint = timeoutHint
  header.returnDiagnostics = 0
  header.auditEntryId = null
  header.additionalHeader = ExtensionObject.newEmpty()
  return header
}

/** The services of a server with one variable, used by a single Session. */
function makeServer() {
  const addressSpace = new AddressSpace()
  const variable = addressSpace.addVariable(
    nodeId,
    'Value',
    NodeId.newNumeric(0, 6),
    Variant.newFrom(uaInt32(1)),
  )
  const manager = new SubscriptionManager(addressSpace)
  const subscriptions = new SubscriptionService(manager)
  const items = new MonitoredItemService(manager)

  const create = (settings: SubscriptionSettings = {}) => {
    const request = Object.assign(new CreateSubscriptionRequest(), {
      requestHeader: makeHeader(),
      requestedPublishingInterval: INTERVAL_MS,
      requestedMaxKeepAliveCount: 5,
      requestedLifetimeCount: 15,
      maxNotificationsPerPublish: 0,
      publishingEnabled: true,
      priority: 0,
      ...settings,
    })
    return subscriptions.createSubscription(request, {
      ...makeOwner(authToken),
      sessionId: NodeId.newNumeric(0, 1),
    } as Session)
  }

  const monitor = (subscriptionId: number, clientHandle = 1, queueSize = 1): void => {
    const itemToMonitor = Object.assign(new ReadValueId(), {
      nodeId,
      attributeId: AttributeId.Value,
      indexRange: '',
      dataEncoding: new QualifiedName(0, ''),
    })
    const requestedParameters = Object.assign(new MonitoringParameters(), {
      clientHandle,
      samplingInterval: INTERVAL_MS,
      queueSize,
      discardOldest: true,
      filter: ExtensionObject.newEmpty(),
    })
    const item = Object.assign(new MonitoredItemCreateRequest(), {
      itemToMonitor,
      requestedParameters,
      monitoringMode: MonitoringModeEnum.Reporting,
    })
    const request = Object.assign(new CreateMonitoredItemsRequest(), {
      requestHeader: makeHeader(),
      subscriptionId,
      timestampsToReturn: TimestampsToReturnEnum.Both,
      itemsToCreate: [item],
    })
    items.createMonitoredItems(request, authToken)
  }

  const publish = ({
    acknowledge = [],
    timeoutHint = 0,
    channelId = OLD_CHANNEL,
  }: {
    acknowledge?: [subscriptionId: number, sequenceNumber: number][]
    timeoutHint?: number
    channelId?: number
  } = {}): Publishing => {
    const request = new PublishRequest()
    request.requestHeader = makeHeader(timeoutHint)
    request.subscriptionAcknowledgements = acknowledge.map(([subscriptionId, sequenceNumber]) =>
      Object.assign(new SubscriptionAcknowledgement(), { subscriptionId, sequenceNumber }))
    const publishing: Publishing = {}
    void subscriptions.publish(request, authToken, channelId).then((response) => {
      publishing.response = response
    })
    return publishing
  }

  const setPublishingMode = (publishingEnabled: boolean, subscriptionIds: number[]) =>
    subscriptions.setPublishingMode(
      Object.assign(new SetPublishingModeRequest(), {
        requestHeader: makeHeader(),
        publishingEnabled,
        subscriptionIds,
      }),
      authToken,
    )

  return {
    manager,
    subscriptions,
    create,
    monitor,
    publish,
    setPublishingMode,
    setValue: (value: number) => variable.setValue(Variant.newFrom(uaInt32(value))),
  }
}

/** Lets publishing cycles pass; 0 only delivers what has been answered already. */
async function passCycles(count: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(count * INTERVAL_MS)
}

function getValues({ response }: Publishing): unknown[] {
  return (response?.notificationMessage?.notificationData ?? []).flatMap(({ data }) =>
    (data as DataChangeNotification).monitoredItems.map(({ value }) => value.value?.value))
}

function getResult({ response }: Publishing): StatusCode | undefined {
  return response?.responseHeader?.serviceResult
}

/** The status with which the server ended a Subscription, if the response is about that. */
function getStatusChange({ response }: Publishing): StatusCode | undefined {
  const data = response?.notificationMessage?.notificationData?.[0]?.data
  return data instanceof StatusChangeNotification ? data.status : undefined
}

let server: ReturnType<typeof makeServer>

beforeEach(() => {
  vi.useFakeTimers()
  server = makeServer()
})

afterEach(() => {
  server.manager.disposeAll()
  vi.useRealTimers()
})

describe('the first message', () => {
  it('is a keep-alive with the sequence number 1 at the end of the first cycle', async () => {
    const { subscriptionId } = server.create({ requestedMaxKeepAliveCount: 50 })
    const publishing = server.publish()

    await passCycles(0.9)
    expect(publishing.response).toBeUndefined()
    await passCycles(0.1)

    expect(publishing.response).toMatchObject({
      subscriptionId,
      availableSequenceNumbers: [],
      notificationMessage: { sequenceNumber: 1, notificationData: [] },
    })
  })

  it('contains the notifications if there are any, but not before the cycle ends', async () => {
    const { subscriptionId } = server.create()
    server.monitor(subscriptionId)
    const publishing = server.publish()

    await passCycles(0.9)
    expect(publishing.response).toBeUndefined()
    await passCycles(0.1)

    expect(getValues(publishing)).toEqual([1])
    expect(publishing.response?.notificationMessage?.sequenceNumber).toBe(1)
  })
})

describe('keep-alive messages', () => {
  it('are sent after the maximum keep-alive count, and do not use up a sequence number', async () => {
    const { subscriptionId } = server.create({ requestedMaxKeepAliveCount: 3 })
    server.monitor(subscriptionId)
    server.publish()
    await passCycles(1)

    for (let message = 0; message < 2; message++) {
      const publishing = server.publish()
      await passCycles(2)
      expect(publishing.response).toBeUndefined()
      await passCycles(1)
      expect(publishing.response?.notificationMessage).toMatchObject({
        sequenceNumber: 2,
        notificationData: [],
      })
    }
  })

  it('are sent although publishing is disabled', async () => {
    server.create({ publishingEnabled: false, requestedMaxKeepAliveCount: 2 })
    const publishings = [server.publish(), server.publish()]

    await passCycles(3)

    expect(publishings.map(getResult)).toEqual([StatusCode.Good, StatusCode.Good])
  })
})

describe('a late Publish request', () => {
  it('is answered at once if notifications are waiting', async () => {
    server.create({ priority: 5 })
    const { subscriptionId } = server.create()
    server.monitor(subscriptionId)
    // The first subscription has sent its first message.
    server.publish()
    await passCycles(1)

    const publishing = server.publish()
    await passCycles(0)

    expect(publishing.response?.subscriptionId).toBe(subscriptionId)
    expect(getValues(publishing)).toEqual([1])
  })

  it('is answered at once if a keep-alive is due', async () => {
    server.create()
    await passCycles(2)

    const publishing = server.publish()
    await passCycles(0)

    expect(publishing.response?.notificationMessage?.notificationData).toEqual([])
  })

  it('is used by the subscription with the highest priority', async () => {
    const [low, high, middle] = [1, 9, 5].map((priority) => server.create({ priority }).subscriptionId)
    await passCycles(2)

    const publishings = [server.publish(), server.publish(), server.publish()]
    await passCycles(0)

    expect(publishings.map(({ response }) => response?.subscriptionId)).toEqual([high, middle, low])
  })
})

describe('several subscriptions', () => {
  it('take turns if they have the same priority', async () => {
    const ids = [server.create().subscriptionId, server.create().subscriptionId]
    ids.forEach((id) => server.monitor(id))
    const counts = new Map<number | undefined, number>()

    for (let value = 2; value < 22; value++) {
      server.setValue(value)
      const publishing = server.publish()
      await passCycles(1)
      const id = publishing.response?.subscriptionId
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }

    expect(counts).toEqual(new Map(ids.map((id) => [id, 10])))
  })

  it('all live as long as the client sends Publish requests, even if they are idle', async () => {
    server.create()
    server.create()
    let publishings = [server.publish(), server.publish()]

    for (let cycle = 0; cycle < 60; cycle++) {
      await passCycles(1)
      publishings = publishings.map((publishing) => (publishing.response ? server.publish() : publishing))
    }

    expect(server.manager.count).toBe(2)
  })
})

describe('more notifications than fit into a message', () => {
  it('are sent in the same cycle with the other waiting requests', async () => {
    const { subscriptionId } = server.create({ maxNotificationsPerPublish: 1 })
    ;[1, 2, 3].forEach((handle) => server.monitor(subscriptionId, handle))
    const publishings = [server.publish(), server.publish(), server.publish(), server.publish()]

    await passCycles(1)

    expect(publishings.map(({ response }) => response?.moreNotifications)).toEqual([
      true,
      true,
      false,
      undefined,
    ])
    expect(
      publishings.map(({ response }) => response?.notificationMessage?.sequenceNumber),
    ).toEqual([1, 2, 3, undefined])
  })

  it('are sent with the next request at once, unless publishing was disabled', async () => {
    const { subscriptionId } = server.create({ maxNotificationsPerPublish: 1 })
    ;[1, 2, 3].forEach((handle) => server.monitor(subscriptionId, handle))
    server.publish()
    await passCycles(1)

    const second = server.publish()
    await passCycles(0)
    expect(getValues(second)).toEqual([1])

    server.setPublishingMode(false, [subscriptionId])
    const third = server.publish()
    await passCycles(1)
    expect(third.response).toBeUndefined()

    server.setPublishingMode(true, [subscriptionId])
    await passCycles(1)
    expect(getValues(third)).toEqual([1])
  })
})

describe('disabled publishing', () => {
  it('does not stop the sampling of the items', async () => {
    const { subscriptionId } = server.create({ publishingEnabled: false })
    server.monitor(subscriptionId, 1, 5)
    for (const value of [2, 3]) {
      server.setValue(value)
      await passCycles(1)
    }

    server.setPublishingMode(true, [subscriptionId])
    const publishing = server.publish()
    await passCycles(1)

    expect(getValues(publishing)).toEqual([1, 2, 3])
  })
})

describe('the lifetime', () => {
  it('ends the subscription, which the next Publish request reports', async () => {
    const { subscriptionId } = server.create()
    await passCycles(14)
    expect(server.manager.count).toBe(1)
    await passCycles(1)
    expect(server.manager.count).toBe(0)

    const publishings = [server.publish(), server.publish()]
    await passCycles(0)

    expect(publishings[0].response?.subscriptionId).toBe(subscriptionId)
    expect(getStatusChange(publishings[0])).toBe(StatusCode.BadTimeout)
    expect(getResult(publishings[1])).toBe(StatusCode.BadNoSubscription)
  })

  it('starts again with every service call that uses the subscription', async () => {
    const { subscriptionId } = server.create()
    const calls = [
      () => server.setPublishingMode(true, [subscriptionId]),
      () => server.monitor(subscriptionId),
      () =>
        server.subscriptions.republish(
          Object.assign(new RepublishRequest(), {
            requestHeader: makeHeader(),
            subscriptionId,
            retransmitSequenceNumber: 1,
          }),
          authToken,
        ),
    ]

    for (const call of calls) {
      await passCycles(10)
      call()
    }
    await passCycles(10)

    expect(server.manager.count).toBe(1)
  })

  it('is not extended by requests that the client has given up', async () => {
    server.create({ requestedMaxKeepAliveCount: 5 })
    server.publish()
    await passCycles(1)
    server.publish({ timeoutHint: INTERVAL_MS })

    await passCycles(17)

    expect(server.manager.count).toBe(0)
  })
})

describe('a Publish request', () => {
  it('returns a result for each acknowledgement', async () => {
    const { subscriptionId } = server.create()
    server.monitor(subscriptionId)
    server.publish()
    await passCycles(1)

    server.setValue(2)
    const publishing = server.publish({
      acknowledge: [[subscriptionId, 1], [subscriptionId, 1], [subscriptionId, 99], [subscriptionId + 1, 1]],
    })
    await passCycles(1)

    expect(publishing.response?.results).toEqual([
      StatusCode.Good,
      StatusCode.BadSequenceNumberUnknown,
      StatusCode.BadSequenceNumberUnknown,
      StatusCode.BadSubscriptionIdInvalid,
    ])
    expect(publishing.response?.availableSequenceNumbers).toEqual([2])
  })

  it('is answered with Bad_Timeout if the client has given it up', async () => {
    server.create()
    server.publish()
    await passCycles(1)
    const publishings = [server.publish({ timeoutHint: 2 * INTERVAL_MS }), server.publish()]

    await passCycles(5)

    expect(publishings.map(getResult)).toEqual([StatusCode.BadTimeout, StatusCode.Good])
  })

  it('can always be queued twice per subscription', async () => {
    for (let count = 0; count < 8; count++) server.create({ requestedPublishingInterval: 60_000 })
    const publishings = Array.from({ length: 17 }, () => server.publish())

    await passCycles(0)

    expect(getResult(publishings[0])).toBe(StatusCode.BadTooManyPublishRequests)
    expect(publishings.slice(1).map(getResult)).toEqual(new Array(16).fill(undefined))
  })
})

describe('Publish requests of a lost channel', () => {
  it.each<[string, () => void]>([
    ['the channel has ended', () => server.manager.onChannelClosed(OLD_CHANNEL)],
    ['the session uses another channel', () => server.manager.onChannelChanged(authToken, NEW_CHANNEL)],
  ])('are not used for notifications once %s', async (_name, loseChannel) => {
    const { subscriptionId } = server.create()
    server.monitor(subscriptionId)
    server.publish()
    await passCycles(1)
    const lost = [server.publish(), server.publish()]

    loseChannel()
    server.setValue(2)
    await passCycles(1)
    const publishing = server.publish({ channelId: NEW_CHANNEL })
    await passCycles(0)

    expect(lost.map(getResult)).toEqual(new Array(2).fill(StatusCode.BadSecureChannelClosed))
    expect(getValues(publishing)).toEqual([2])
    expect(publishing.response?.notificationMessage?.sequenceNumber).toBe(2)
  })
})

describe('the end of a session', () => {
  it('answers its Publish requests with Bad_SessionClosed', async () => {
    server.create()
    const publishing = server.publish()

    server.manager.endSession(authToken, { deleteSubscriptions: true })
    await passCycles(0)

    expect(getResult(publishing)).toBe(StatusCode.BadSessionClosed)
    expect(server.manager.count).toBe(0)
  })

  it('leaves subscriptions alone until their lifetime ends if they are not to be deleted', async () => {
    server.create()

    server.manager.endSession(authToken, { deleteSubscriptions: false })

    await passCycles(14)
    expect(server.manager.count).toBe(1)
    await passCycles(1)
    expect(server.manager.count).toBe(0)
  })
})

describe('the parameters of a subscription', () => {
  it('get the smallest supported values if the client requests 0', () => {
    expect(
      server.create({ requestedPublishingInterval: 0, requestedMaxKeepAliveCount: 0 }),
    ).toMatchObject({ revisedPublishingInterval: 50, revisedMaxKeepAliveCount: 1 })
  })

  it('always have a lifetime of three keep-alive intervals', () => {
    const { revisedLifetimeCount, revisedMaxKeepAliveCount } = server.create({
      requestedMaxKeepAliveCount: 0xffff_ffff,
      requestedLifetimeCount: 0xffff_ffff,
    })

    expect(revisedLifetimeCount).toBeGreaterThanOrEqual(3 * revisedMaxKeepAliveCount)
    expect(revisedLifetimeCount).toBeLessThanOrEqual(0xffff_ffff)
  })

  it('can be modified, including the size of the messages and the priority', async () => {
    const { subscriptionId } = server.create({ maxNotificationsPerPublish: 1 })
    const other = server.create({ priority: 5 }).subscriptionId
    ;[1, 2].forEach((handle) => server.monitor(subscriptionId, handle))

    server.subscriptions.modifySubscription(
      Object.assign(new ModifySubscriptionRequest(), {
        requestHeader: makeHeader(),
        subscriptionId,
        requestedPublishingInterval: INTERVAL_MS,
        requestedMaxKeepAliveCount: 5,
        requestedLifetimeCount: 15,
        maxNotificationsPerPublish: 2,
        priority: 9,
      }),
      authToken,
    )
    await passCycles(1)
    const publishings = [server.publish(), server.publish()]
    await passCycles(0)

    expect(publishings.map(({ response }) => response?.subscriptionId)).toEqual([subscriptionId, other])
    expect(getValues(publishings[0])).toEqual([1, 1])
  })
})

describe('an empty list of subscriptions', () => {
  it('is reported with Bad_NothingToDo', () => {
    const deletion = server.subscriptions.deleteSubscriptions(
      Object.assign(new DeleteSubscriptionsRequest(), { requestHeader: makeHeader(), subscriptionIds: [] }),
      authToken,
    )

    expect(deletion.responseHeader?.serviceResult).toBe(StatusCode.BadNothingToDo)
    expect(server.setPublishingMode(true, []).responseHeader?.serviceResult).toBe(StatusCode.BadNothingToDo)
  })
})
