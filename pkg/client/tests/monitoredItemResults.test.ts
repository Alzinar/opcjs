/** What the client tells about monitored items: refused ones, and the status of the values. */
import { describe, expect, it, vi } from 'vitest'
import {
  type CreateMonitoredItemsRequest,
  type ISecureChannel,
  NodeId,
  StatusCode,
  StatusCodeGetFlagBits,
  Variant,
} from 'opcjs-base'

import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { SubscriptionHandler } from '../src/subscription/subscriptionHandler.js'

type SubscriptionService = ConstructorParameters<typeof SubscriptionHandler>[0]

const nodeIds = [1, 2, 3].map((id) => NodeId.newNumeric(1, id))

/** Subscribes to all nodes on a server that answers with these results and values. */
async function subscribe(results: StatusCode[], values: object[] = []) {
  const channel = {
    issueServiceRequest: async (request: CreateMonitoredItemsRequest) => ({
      responseHeader: { serviceResult: StatusCode.Good, requestHandle: request.requestHeader.requestHandle },
      results: results.map((statusCode) => ({ statusCode })),
    }),
  } as unknown as ISecureChannel
  const messages = [{
    subscriptionId: 1,
    availableSequenceNumbers: [1],
    notificationMessage: {
      sequenceNumber: 1,
      notificationData: [{
        typeId: NodeId.newNumeric(0, 811),
        data: { monitoredItems: values.map((value, clientHandle) => ({ clientHandle, value })) },
      }],
    },
  }]
  const handler = new SubscriptionHandler(
    {
      createSubscription: async () => ({ subscriptionId: 1 }),
      publish: async () => messages.shift() ?? new Promise<never>(() => undefined),
    } as unknown as SubscriptionService,
    new MonitoredItemService(NodeId.newNumeric(0, 1), channel),
    1,
  )
  const callback = vi.fn()
  const subscription = await handler.subscribe(nodeIds, callback)
  await new Promise((resolve) => setTimeout(resolve, 0))
  handler.stop()
  return { subscription, callback }
}

describe('client.subscribe()', () => {
  it('returns the nodes that the server refuses to monitor', async () => {
    const { subscription } = await subscribe([StatusCode.Good, StatusCode.BadNodeIdUnknown, StatusCode.Good])

    expect(subscription.failedItems).toEqual([{ id: nodeIds[1], statusCode: StatusCode.BadNodeIdUnknown }])
  })

  it('passes the status of each value to the callback', async () => {
    const { subscription, callback } = await subscribe([0, 0, 0], [
      { value: Variant.newFrom('a') },
      { value: Variant.newFrom('b'), statusCode: 0x0480 },
      { statusCode: StatusCode.BadNodeIdUnknown },
    ])

    expect(subscription.failedItems).toEqual([])
    const notifications = callback.mock.calls.flatMap(([data]) => data)
    expect(notifications).toEqual([
      { id: nodeIds[0], value: 'a', statusCode: StatusCode.Good },
      { id: nodeIds[1], value: 'b', statusCode: 0x0480 },
      { id: nodeIds[2], value: undefined, statusCode: StatusCode.BadNodeIdUnknown },
    ])
    expect(StatusCodeGetFlagBits(notifications[1].statusCode).Overflow).toBe(true)
  })
})
