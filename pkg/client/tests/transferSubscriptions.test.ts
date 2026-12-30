/** Unit tests for subscriptions that continue in a new Session (OPC 10000-4 §5.14.7 and §6.7). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChannelClosedError, NodeId, ServiceError, StatusCode, TransferResult } from 'opcjs-base'

import type { Subscription } from '../src/subscription/subscription.js'
import { SubscriptionHandler } from '../src/subscription/subscriptionHandler.js'

type Services = ConstructorParameters<typeof SubscriptionHandler>
type Acknowledgement = { subscriptionId: number; sequenceNumber: number }

const nodeId = NodeId.newNumeric(0, 1)

function makeResult(statusCode: StatusCode, availableSequenceNumbers: number[] = []): TransferResult {
  return Object.assign(new TransferResult(), { statusCode, availableSequenceNumbers })
}

function makeMessage(sequenceNumber: number) {
  return {
    sequenceNumber,
    publishTime: new Date(),
    notificationData: [
      {
        typeId: NodeId.newNumeric(0, 811), // DataChangeNotification
        data: { monitoredItems: [{ clientHandle: 0, value: { value: { value: sequenceNumber } } }] },
      },
    ],
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** A server that sends `messages` for subscription 1, and has none of them for Republish. */
function makeService(messages: number[] = [], firstId = 1) {
  let nextId = firstId
  const calls: string[] = []
  const received = messages.map((sequenceNumber) => ({
    subscriptionId: 1,
    availableSequenceNumbers: [sequenceNumber],
    moreNotifications: false,
    notificationMessage: makeMessage(sequenceNumber),
  }))
  return {
    calls,
    createSubscription: vi.fn(async () => ({
      subscriptionId: nextId++,
      revisedPublishingInterval: 100,
      revisedMaxKeepAliveCount: 10,
      revisedLifetimeCount: 30,
    })),
    deleteSubscriptions: vi.fn(async (_ids: number[]) => {
      calls.push('delete')
    }),
    publish: vi.fn((_acknowledgements: Acknowledgement[]): Promise<unknown> => {
      calls.push('publish')
      const response = received.shift()
      return response ? Promise.resolve(response) : new Promise(() => undefined)
    }),
    republish: vi.fn(async (subscriptionId: number, _sequenceNumber: number): Promise<unknown> => {
      calls.push(`republish for ${subscriptionId}`)
      throw new ServiceError('not available', StatusCode.BadMessageNotAvailable)
    }),
    transferSubscriptions: vi.fn(async (ids: number[]): Promise<TransferResult[]> => {
      calls.push('transfer')
      return ids.map(() => makeResult(StatusCode.Good))
    }),
  }
}

describe('Subscriptions after the session was replaced', () => {
  const monitoredItems = { createMonitoredItems: async () => [] } as unknown as Services[1]
  let handler: SubscriptionHandler
  let next: ReturnType<typeof makeService>
  let values: unknown[]
  const onSubscriptionsLost = vi.fn()
  const onPublishError = vi.fn()
  const onSubscriptionRestored = vi.fn()

  /** Creates subscriptions in the first session, which receive `messages`. */
  async function subscribe(count: number, messages: number[] = []): Promise<Subscription[]> {
    handler = new SubscriptionHandler(makeService(messages) as unknown as Services[0], monitoredItems, 1)
    Object.assign(handler, { onSubscriptionsLost, onPublishError, onSubscriptionRestored })
    const subscriptions: Subscription[] = []
    for (let i = 0; i < count; i++) {
      subscriptions.push(await handler.subscribe([nodeId], ([{ value }]) => values.push(value)))
    }
    await settle()
    return subscriptions
  }

  /** Continues on a new connection, by default with a new session. */
  async function reconnect({ isReplaced = true } = {}): Promise<void> {
    if (isReplaced) handler.handleSessionReplaced()
    else Object.assign(handler, { isRunning: false }) // As after a Publish request that failed.
    handler.updateServices(next as unknown as Services[0], monitoredItems)
    handler.restartPublishLoop()
    await settle()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    next = makeService([], 11)
    values = []
  })

  afterEach(() => handler.stop())

  it('are transferred before lost messages are requested', async () => {
    await subscribe(2)

    await reconnect()

    expect(next.transferSubscriptions).toHaveBeenCalledWith([1, 2])
    expect(next.calls).toEqual(['transfer', 'republish for 1', 'republish for 2', 'publish'])
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })

  it('are not transferred if the session is still the same', async () => {
    await subscribe(1)
    await reconnect({ isReplaced: false })
    expect(next.calls).toEqual(['republish for 1', 'publish'])
  })

  it('are transferred only once', async () => {
    await subscribe(1)
    await reconnect()
    next = makeService()

    await reconnect({ isReplaced: false })

    expect(next.transferSubscriptions).not.toHaveBeenCalled()
  })

  it('continue with the next message, and do not acknowledge what the server has forgotten', async () => {
    await subscribe(1, [1, 2])
    next = makeService([3])
    next.transferSubscriptions.mockResolvedValue([makeResult(StatusCode.Good, [2, 3])])

    await reconnect()

    expect(next.republish).toHaveBeenCalledWith(1, 3)
    expect(values).toEqual([1, 2, 3])
    expect(next.publish.mock.calls[0][0].map(({ sequenceNumber }) => sequenceNumber)).toEqual([2])
  })

  it('ignore what the previous session still answers', async () => {
    let answer: (response: unknown) => void = () => undefined
    const first = makeService()
    first.publish.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    handler = new SubscriptionHandler(first as unknown as Services[0], monitoredItems, 1)
    Object.assign(handler, { onSubscriptionsLost, onPublishError })
    await handler.subscribe([nodeId], () => undefined)
    await reconnect()

    const data = { status: StatusCode.GoodSubscriptionTransferred }
    answer({
      subscriptionId: 1,
      availableSequenceNumbers: [],
      notificationMessage: {
        sequenceNumber: 1,
        notificationData: [{ typeId: NodeId.newNumeric(0, 818), data }], // StatusChangeNotification
      },
    })
    await settle()

    expect(handler.hasActiveSubscription()).toBe(true)
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })

  it('are created again if the server refuses to transfer them, without affecting the others', async () => {
    const [, refused] = await subscribe(3)
    next.transferSubscriptions.mockResolvedValue([
      makeResult(StatusCode.Good),
      makeResult(StatusCode.BadSubscriptionIdInvalid),
      makeResult(StatusCode.BadNothingToDo), // Belongs to the session already.
    ])

    await reconnect()

    expect(next.createSubscription).toHaveBeenCalledTimes(1)
    expect(onSubscriptionRestored.mock.calls).toEqual([[refused]])
    expect(refused.subscriptionId).toBe(11)
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
    expect(next.calls).toEqual(['republish for 1', 'republish for 3', 'publish'])
  })

  it.each([
    ['refuses all of them', async (ids: number[]) => ids.map(() => makeResult(StatusCode.BadUserAccessDenied))],
    ['returns no results', async () => []],
    [
      'does not support it',
      () => Promise.reject(new ServiceError('unsupported', StatusCode.BadServiceUnsupported)),
    ],
  ])('are all created again if the server %s', async (_, transfer) => {
    const subscriptions = await subscribe(2)
    next.transferSubscriptions.mockImplementation(transfer)

    await reconnect()

    expect(subscriptions.map(({ subscriptionId }) => subscriptionId)).toEqual([11, 12])
    expect(onSubscriptionRestored.mock.calls).toEqual(subscriptions.map((subscription) => [subscription]))
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
    expect(next.publish).toHaveBeenCalledTimes(1)
  })

  it('are transferred on the next connection if this one is lost', async () => {
    await subscribe(1)
    next.transferSubscriptions.mockRejectedValueOnce(new ChannelClosedError('lost'))
    await reconnect()
    expect(onPublishError).toHaveBeenCalledTimes(1)
    expect(next.publish).not.toHaveBeenCalled()

    await reconnect({ isReplaced: false })

    expect(next.calls).toEqual(['transfer', 'republish for 1', 'publish'])
    expect(onSubscriptionsLost).not.toHaveBeenCalled()
  })

  it('are deleted only after the transfer', async () => {
    const [subscription] = await subscribe(1)
    let finish: (results: TransferResult[]) => void = () => undefined
    next.transferSubscriptions.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    await reconnect()

    const deletion = subscription.delete()
    await settle()
    expect(next.deleteSubscriptions).not.toHaveBeenCalled()

    finish([makeResult(StatusCode.Good)])
    await deletion
    expect(next.deleteSubscriptions).toHaveBeenCalledWith([1])
    expect(handler.hasEntries()).toBe(false)
  })
})
