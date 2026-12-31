/** Subscriptions that the server has lost, and that the client creates again (OPC 10000-4 §6.7). */
import { ChannelClosedError, EventFilter, NodeId, ServiceError, StatusCode } from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NamespaceTable } from '../src/namespaceTable.js'
import type { FailedItem, Subscription } from '../src/subscription/subscription.js'
import { SubscriptionHandler } from '../src/subscription/subscriptionHandler.js'

type Services = ConstructorParameters<typeof SubscriptionHandler>
type Item = { id: NodeId; handle: number }

const DATA_CHANGE = 811
const STATUS_CHANGE = 818
const UA_URI = 'http://opcfoundation.org/UA/'
const nodeId = NodeId.newNumeric(2, 5)

const onSubscriptionsLost = vi.fn()
const onSubscriptionRestored = vi.fn()
const onPublishError = vi.fn()
const onShutdown = vi.fn()
let handler: SubscriptionHandler
let uris: string[]
let values: { id: string; value: unknown }[]

function refuse(statusCode: StatusCode): Promise<never> {
  return Promise.reject(new ServiceError('refused', statusCode))
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** A Session on the server, which knows no subscriptions of other ones. */
class FakeSession {
  readonly items: Item[][] = []
  readonly subscriptions = {
    createSubscription: vi.fn(async (_options?: object) => ({
      subscriptionId: this.nextId++, revisedPublishingInterval: 100, revisedMaxKeepAliveCount: 10, revisedLifetimeCount: 30,
    })),
    deleteSubscriptions: vi.fn(async (_ids: number[]) => undefined),
    transferSubscriptions: vi.fn(() => refuse(StatusCode.BadServiceUnsupported)),
    republish: vi.fn(() => refuse(StatusCode.BadMessageNotAvailable)),
    publish: vi.fn(() => new Promise<unknown>((resolve, reject) => {
      this.answer = resolve
      this.fail = reject
    })),
  }
  private readonly create = async (_id: number, items: Item[]): Promise<FailedItem[]> => {
    this.items.push([...items])
    return []
  }
  readonly monitoredItems = {
    createMonitoredItems: vi.fn(this.create),
    createEventMonitoredItems: vi.fn(this.create),
  }
  private answer: (response: unknown) => void = () => undefined
  /** Ends the current Publish request. */
  fail: (error: Error) => void = () => undefined

  constructor(private nextId: number) {}

  get services(): [Services[0], Services[1]] {
    return [this.subscriptions as unknown as Services[0], this.monitoredItems as unknown as Services[1]]
  }

  private async send(subscriptionId: number, notificationData: object[]): Promise<void> {
    this.answer({
      subscriptionId,
      availableSequenceNumbers: [],
      notificationMessage: { sequenceNumber: 1, publishTime: new Date(), notificationData },
    })
    await settle()
  }

  sendValue(subscriptionId: number, value: unknown, item = this.items.at(-1)?.[0]): Promise<void> {
    const monitoredItems = [{ clientHandle: item?.handle, value: { value: { value } } }]
    return this.send(subscriptionId, [{ typeId: NodeId.newNumeric(0, DATA_CHANGE), data: { monitoredItems } }])
  }

  sendStatus(subscriptionId: number, status: StatusCode): Promise<void> {
    return this.send(subscriptionId, [{ typeId: NodeId.newNumeric(0, STATUS_CHANGE), data: { status } }])
  }
}

let first: FakeSession
let next: FakeSession

function subscribe(ids = [nodeId], options = {}): Promise<Subscription> {
  return handler.subscribe(ids, (data) => {
    values.push(...data.map(({ id, value }) => ({ id: id.toString(), value })))
  }, options)
}

/** The server was restarted: the client has a new Session, and there are no subscriptions. */
async function replaceSession(session = next): Promise<void> {
  handler.handleSessionReplaced()
  handler.updateServices(...session.services)
  handler.restartPublishLoop()
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  first = new FakeSession(1)
  next = new FakeSession(11)
  uris = [UA_URI, 'urn:server', 'urn:machine']
  values = []
  handler = new SubscriptionHandler(...first.services, 1)
  Object.assign(handler, {
    onSubscriptionsLost, onSubscriptionRestored, onPublishError, onShutdown,
    getNamespaceTable: async () => new NamespaceTable(uris),
  })
})

afterEach(() => handler.stop())

describe('A subscription that is created again', () => {
  it('has the same options, and reports to the same callback', async () => {
    const options = { requestedPublishingInterval: 123, samplingInterval: 45, queueSize: 6 }
    await subscribe([nodeId], options)
    await replaceSession()
    await next.sendValue(11, 'new')

    expect(next.subscriptions.createSubscription).toHaveBeenCalledWith(options)
    expect(next.monitoredItems.createMonitoredItems).toHaveBeenCalledWith(11, expect.anything(), options)
    expect(values).toEqual([{ id: nodeId.toString(), value: 'new' }])
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })

  it('has the same handle, which knows the new id and can delete it', async () => {
    const subscription = await subscribe()
    await replaceSession()

    expect(onSubscriptionRestored.mock.calls).toEqual([[subscription]])
    expect(onSubscriptionRestored.mock.calls[0][0]).toBe(subscription)
    expect(subscription.subscriptionId).toBe(11)

    await subscription.delete()
    expect(next.subscriptions.deleteSubscriptions).toHaveBeenCalledWith([11])
    expect(handler.hasEntries()).toBe(false)
  })

  it('tells which nodes the server does not monitor any more', async () => {
    const subscription = await subscribe()
    expect(subscription.failedItems).toEqual([])
    const failed = { id: nodeId, statusCode: StatusCode.BadNodeIdUnknown }
    next.monitoredItems.createMonitoredItems.mockResolvedValue([failed])

    await replaceSession()

    expect(subscription.failedItems).toEqual([failed])
    expect(onSubscriptionRestored).toHaveBeenCalledOnce()
  })

  it('can be created again more than once', async () => {
    const subscription = await subscribe()
    await replaceSession()
    await replaceSession(new FakeSession(21))
    expect(subscription.subscriptionId).toBe(21)
    expect(onSubscriptionRestored).toHaveBeenCalledTimes(2)
  })

  it('is not affected by a callback that throws', async () => {
    onSubscriptionRestored.mockImplementationOnce(() => {
      throw new Error('error of the application')
    })
    const [a, b] = [await subscribe(), await subscribe()]
    await replaceSession()
    expect([a.subscriptionId, b.subscriptionId]).toEqual([11, 12])
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })
})

describe('The reason for the loss', () => {
  it('can be that the server has no subscription any more', async () => {
    const subscription = await subscribe()
    await first.sendValue(1, 'old')
    first.fail(new ServiceError('none', StatusCode.BadNoSubscription))
    await settle()
    expect(subscription.subscriptionId).toBe(2)
    expect(onPublishError).not.toHaveBeenCalled()
  })

  it('can be that its lifetime is over', async () => {
    const subscription = await subscribe()
    await first.sendValue(1, 'old')
    await first.sendStatus(1, StatusCode.BadTimeout)
    expect(subscription.subscriptionId).toBe(2)
    expect(handler.hasActiveSubscription()).toBe(true)
  })

  it('can be a shutdown, after which the client has to wait for the next connection', async () => {
    const subscription = await subscribe()
    await first.sendStatus(1, StatusCode.BadShutdown)
    expect(onShutdown).toHaveBeenCalledOnce()
    expect(first.subscriptions.createSubscription).toHaveBeenCalledTimes(1)
    expect(handler.hasEntries()).toBe(true)

    await replaceSession()
    expect(subscription.subscriptionId).toBe(11)
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })

  it.each([
    ['another session has got it', StatusCode.GoodSubscriptionTransferred],
    ['the server ends it for another reason', StatusCode.BadUserAccessDenied],
  ])('is respected if %s', async (_, status) => {
    await subscribe()
    await first.sendValue(1, 'old')
    await first.sendStatus(1, status)
    expect(first.subscriptions.createSubscription).toHaveBeenCalledTimes(1)
    expect(onSubscriptionsLost).toHaveBeenCalledWith([1], expect.objectContaining({ statusCode: status }))
  })

  it('makes the client give up if it occurs again before the server has sent anything', async () => {
    await subscribe()
    await first.sendValue(1, 'old')
    await first.sendStatus(1, StatusCode.BadTimeout)
    await first.sendStatus(2, StatusCode.BadTimeout)
    expect(first.subscriptions.createSubscription).toHaveBeenCalledTimes(2)
    expect(onSubscriptionsLost.mock.calls).toEqual([[[2], expect.any(Error)]])
    expect(handler.hasEntries()).toBe(false)
  })
})

describe('If the server has other namespaces', () => {
  it('the subscription monitors the same nodes with their new NodeIds', async () => {
    await subscribe([nodeId, NodeId.newNumeric(0, 7)])
    uris = [UA_URI, 'urn:server', 'urn:other', 'urn:machine']
    await replaceSession()
    await next.sendValue(11, 'new')
    expect(next.items[0].map(({ id }) => id.toString())).toEqual(['ns=3;i=5', 'ns=0;i=7'])
    expect(values).toEqual([{ id: 'ns=3;i=5', value: 'new' }])

    // The NodeIds are always derived from the original ones.
    uris = [UA_URI, 'urn:server', 'urn:machine']
    const last = new FakeSession(21)
    await replaceSession(last)
    expect(last.items[0].map(({ id }) => id.toString())).toEqual(['ns=2;i=5', 'ns=0;i=7'])
  })

  it('nodes of a namespace that does not exist any more are failed items', async () => {
    const subscription = await subscribe([nodeId, NodeId.newNumeric(0, 7)])
    uris = [UA_URI, 'urn:server']
    await replaceSession()
    expect(next.items[0].map(({ id }) => id.toString())).toEqual(['ns=0;i=7'])
    expect(subscription.failedItems).toEqual([{ id: nodeId, statusCode: StatusCode.BadNodeIdUnknown }])
  })

  it('a subscription without any node left is lost', async () => {
    await subscribe()
    uris = [UA_URI, 'urn:server']
    await replaceSession()
    expect(next.subscriptions.createSubscription).not.toHaveBeenCalled()
    expect(onSubscriptionsLost).toHaveBeenCalledWith([1], expect.any(Error))
  })

  it.each([
    ['is lost, because the filter contains the old indexes', ['urn:server', 'urn:other', 'urn:machine'], 0],
    ['is created again if there are only additional ones', ['urn:server', 'urn:machine', 'urn:other'], 1],
  ])('a subscription with an own event filter %s', async (_, newUris, count) => {
    await handler.subscribeEvent([NodeId.newNumeric(0, 2253)], () => undefined, { eventFilter: new EventFilter() })
    uris = [UA_URI, ...newUris]
    await replaceSession()
    expect(next.monitoredItems.createEventMonitoredItems).toHaveBeenCalledTimes(count)
    expect(onSubscriptionsLost).toHaveBeenCalledTimes(1 - count)
  })
})

describe('If creating it again fails', () => {
  it('because the server refuses it, the application is told once for all of them', async () => {
    await subscribe()
    await subscribe()
    next.subscriptions.createSubscription.mockImplementation(() => refuse(StatusCode.BadTooManySubscriptions))
    await replaceSession()
    expect(onSubscriptionsLost).toHaveBeenCalledOnce()
    expect(onSubscriptionsLost).toHaveBeenCalledWith([1, 2], expect.objectContaining({
      cause: expect.objectContaining({ statusCode: StatusCode.BadTooManySubscriptions }) as unknown,
    }))
    expect(handler.hasEntries()).toBe(false)
  })

  it.each([
    ['the connection is lost', () => Promise.reject(new ChannelClosedError('lost'))],
    ['the server is busy', () => refuse(StatusCode.BadServerTooBusy)],
  ])('because %s, the client continues on the next connection', async (_, fail) => {
    const subscription = await subscribe()
    next.subscriptions.createSubscription.mockImplementationOnce(fail)
    await replaceSession()
    expect(onPublishError).toHaveBeenCalledOnce()
    expect(handler.hasEntries()).toBe(true)

    await replaceSession(new FakeSession(21))
    expect(subscription.subscriptionId).toBe(21)
    expect(onSubscriptionRestored).toHaveBeenCalledOnce()
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })

  it('after the server has created the subscription without its items, that one is deleted', async () => {
    const subscription = await subscribe()
    next.monitoredItems.createMonitoredItems.mockRejectedValueOnce(new ChannelClosedError('lost'))
    next.subscriptions.deleteSubscriptions.mockRejectedValueOnce(new ChannelClosedError('lost'))
    await replaceSession()

    const last = new FakeSession(21)
    await replaceSession(last)
    expect(last.subscriptions.deleteSubscriptions).toHaveBeenCalledWith([11])
    expect(last.subscriptions.createSubscription).toHaveBeenCalledTimes(1)
    expect(subscription.subscriptionId).toBe(21)
  })
})

describe('A subscription that the application deletes', () => {
  it('while the client waits for a connection is not created again', async () => {
    const subscription = await subscribe()
    next.subscriptions.createSubscription.mockRejectedValueOnce(new ChannelClosedError('lost'))
    await replaceSession()
    await subscription.delete()
    await replaceSession(new FakeSession(21))
    expect(onSubscriptionRestored).not.toHaveBeenCalled()
    expect(handler.hasEntries()).toBe(false)
  })

  it('while it is created again is deleted on the server', async () => {
    const subscription = await subscribe()
    let create: (response: object) => void = () => undefined
    next.subscriptions.createSubscription.mockReturnValueOnce(new Promise<never>((resolve) => {
      create = resolve as (response: object) => void
    }))
    await replaceSession()

    await subscription.delete()
    create({ subscriptionId: 11, revisedPublishingInterval: 100, revisedMaxKeepAliveCount: 10, revisedLifetimeCount: 30 })
    await settle()

    expect(next.subscriptions.deleteSubscriptions).toHaveBeenCalledWith([11])
    expect(next.items).toEqual([])
    expect(onSubscriptionRestored).not.toHaveBeenCalled()
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
    expect(handler.hasEntries()).toBe(false)
  })

  it('without success is not created again either', async () => {
    const subscription = await subscribe()
    first.subscriptions.deleteSubscriptions.mockRejectedValueOnce(new ChannelClosedError('lost'))
    await expect(subscription.delete()).rejects.toThrow('lost')
    await replaceSession()
    expect(next.subscriptions.createSubscription).not.toHaveBeenCalled()
    expect(onSubscriptionsLost).toHaveBeenCalledWith([1], expect.any(Error))
  })
})
