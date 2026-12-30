/**
 * Unit tests for messages of the server that got lost together with a connection (OPC 10000-4 §6.7),
 * and for callbacks that fail.
 */

import { describe, expect, it, vi } from 'vitest'
import { ChannelClosedError, NodeId, ServiceError, StatusCode } from 'opcjs-base'

import { getMissedCount, getNextSequenceNumber } from '../src/subscription/sequenceNumber.js'
import { SubscriptionHandler } from '../src/subscription/subscriptionHandler.js'

type Services = ConstructorParameters<typeof SubscriptionHandler>

/** A NotificationMessage with one value for the client handle 0. */
function makeMessage(sequenceNumber: number, value: unknown = sequenceNumber) {
  return {
    sequenceNumber,
    publishTime: new Date(),
    notificationData: [
      {
        typeId: NodeId.newNumeric(0, 811), // DataChangeNotification
        data: { monitoredItems: [{ clientHandle: 0, value: { value: { value } } }] },
      },
    ],
  }
}

function makeResponse(sequenceNumber: number) {
  return {
    subscriptionId: 1,
    availableSequenceNumbers: [sequenceNumber],
    moreNotifications: false,
    notificationMessage: makeMessage(sequenceNumber),
  }
}

/**
 * A handler with subscription 1 on a connection that is lost after `messages`.
 *
 * @param republish - What the server does on the new connection.
 */
async function loseConnection(
  messages: number[],
  republish: (subscriptionId: number, sequenceNumber: number) => Promise<unknown>,
) {
  const calls: string[] = []
  const values: unknown[] = []
  const responses = messages.map(makeResponse)
  const publish = vi.fn(async (_acknowledgements: { sequenceNumber: number }[]) => {
    const response = responses.shift()
    if (response === undefined) throw new ChannelClosedError('lost')
    return response
  })
  const monitoredItems = { createMonitoredItems: async () => undefined } as unknown as Services[1]
  const handler = new SubscriptionHandler(
    { createSubscription: async () => ({ subscriptionId: 1 }), publish } as unknown as Services[0],
    monitoredItems,
    1,
  )
  handler.onPublishError = vi.fn()
  handler.onSubscriptionsLost = vi.fn()
  await handler.subscribe([NodeId.newNumeric(0, 1)], ([{ value }]) => values.push(value))
  await settle()
  expect(handler.onPublishError).toHaveBeenCalledTimes(1)

  const publishAgain = vi.fn((_acknowledgements: { sequenceNumber: number }[]) => {
    calls.push('publish')
    return new Promise<never>(() => undefined)
  })
  const reconnect = async (): Promise<void> => {
    handler.updateServices(
      {
        publish: publishAgain,
        republish: (subscriptionId: number, sequenceNumber: number) => {
          calls.push(`republish ${sequenceNumber}`)
          return republish(subscriptionId, sequenceNumber)
        },
      } as unknown as Services[0],
      monitoredItems,
    )
    handler.restartPublishLoop()
    await settle()
  }
  await reconnect()
  return { handler, calls, values, publishAgain, reconnect }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function rejectWith(statusCode: StatusCode): Promise<never> {
  return Promise.reject(new ServiceError('refused', statusCode))
}

describe('Messages that were lost with the connection', () => {
  it('are requested again before the client publishes', async () => {
    const { calls, values, publishAgain, handler } = await loseConnection([1, 2], async (_id, number) =>
      number <= 4 ? makeMessage(number) : rejectWith(StatusCode.BadMessageNotAvailable))

    expect(calls).toEqual(['republish 3', 'republish 4', 'republish 5', 'publish'])
    expect(values).toEqual([1, 2, 3, 4])
    // The acknowledgement that was sent on the lost connection is repeated.
    expect(publishAgain.mock.calls[0][0].map(({ sequenceNumber }) => sequenceNumber)).toEqual([2, 3, 4])
    handler.stop()
  })

  it('do not prevent publishing if the server cannot send them again', async () => {
    const { calls, handler } = await loseConnection([1], () => rejectWith(StatusCode.BadServiceUnsupported))

    expect(calls).toEqual(['republish 2', 'publish'])
    expect(handler.onSubscriptionsLost).not.toHaveBeenCalled()
    handler.stop()
  })

  it('show that the server does not have the subscription any more', async () => {
    const { calls, handler } = await loseConnection([1], () => rejectWith(StatusCode.BadSubscriptionIdInvalid))

    expect(calls).toEqual(['republish 2'])
    // It has to be created again, which this service cannot do.
    expect(handler.hasActiveSubscription()).toBe(false)
    expect(handler.onSubscriptionsLost).toHaveBeenCalledWith([1], expect.any(Error))
    expect(handler.hasEntries()).toBe(false)
  })

  it('are requested on the next connection if this one is lost as well', async () => {
    const answers = [
      () => Promise.reject(new ChannelClosedError('lost again')),
      async () => makeMessage(2),
      () => rejectWith(StatusCode.BadMessageNotAvailable),
    ]
    const { calls, values, handler, reconnect } = await loseConnection([1], () => answers.shift()!())
    expect(calls).toEqual(['republish 2'])
    expect(handler.onPublishError).toHaveBeenCalledTimes(2)
    expect(handler.hasActiveSubscription()).toBe(false)

    await reconnect()

    expect(calls).toEqual(['republish 2', 'republish 2', 'republish 3', 'publish'])
    expect(values).toEqual([1, 2])
    handler.stop()
  })

  it('are not requested endlessly from a server that sends something else', async () => {
    const { calls, values, handler } = await loseConnection([1], async () => makeMessage(1))

    expect(calls).toEqual(['republish 2', 'publish'])
    expect(values).toEqual([1])
    handler.stop()
  })
})

describe('A value callback that throws', () => {
  it('does not stop the subscription', async () => {
    const responses = [1, 2, 3].map(makeResponse)
    const publish = vi.fn(async () => responses.shift() ?? new Promise<never>(() => undefined))
    const handler = new SubscriptionHandler(
      { createSubscription: async () => ({ subscriptionId: 1 }), publish } as unknown as Services[0],
      { createMonitoredItems: async () => undefined } as unknown as Services[1],
      1,
    )
    const callback = vi.fn(() => {
      throw new Error('error of the application')
    })

    await handler.subscribe([NodeId.newNumeric(0, 1)], callback)
    await settle()

    expect(callback).toHaveBeenCalledTimes(3)
    expect(publish).toHaveBeenCalledTimes(4)
    handler.stop()
  })
})

describe('Sequence numbers', () => {
  it('continue with 1 after the largest one', () => {
    expect(getNextSequenceNumber(1)).toBe(2)
    expect(getNextSequenceNumber(0xffff_ffff)).toBe(1)
  })

  it.each([
    [5, 5, 0],
    [5, 8, 3],
    [5, 4, 0],
    [0xffff_ffff, 2, 2],
  ])('%i expected and %i received: %i missed', (expected, received, missed) => {
    expect(getMissedCount(expected, received)).toBe(missed)
  })
})
