import { describe, expect, it, vi } from 'vitest'

import {
  ChannelSecurity,
  CallMethodResult,
  CallRequest,
  CallResponse,
  CreateMonitoredItemsRequest,
  CreateMonitoredItemsResponse,
  CreateSubscriptionRequest,
  CreateSubscriptionResponse,
  DeleteSubscriptionsRequest,
  DeleteSubscriptionsResponse,
  MessageSecurityModeEnum,
  NodeId,
  PublishRequest,
  PublishResponse,
  StatusCode,
  Variant,
  type IOpcType,
  type ISecureChannel,
} from 'opcjs-base'

import { MethodService } from '../src/services/methodService.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import { SubscriptionHandler } from '../src/subscription/subscriptionHandler.js'

type ChannelSetup = {
  channel: ISecureChannel
  requests: IOpcType[]
}

const goodResponseHeader = { serviceResult: StatusCode.Good }

const createChannel = (
  operationStatus = StatusCode.Good,
  deleteResults?: number[] | number[][],
): ChannelSetup => {
  const requests: IOpcType[] = []
  let nextSubscriptionId = 40
  const channel: ISecureChannel = {
    getSecurityPolicy: () => 'None',
    getSecurity: () => ChannelSecurity.none,
    getSecurityMode: () => MessageSecurityModeEnum.None,
    getEndpointUrl: () => 'opc.test',
    issueServiceRequest: async (request) => {
      requests.push(request)

      if (request instanceof CreateSubscriptionRequest) {
        const response = new CreateSubscriptionResponse()
        response.responseHeader = goodResponseHeader as CreateSubscriptionResponse['responseHeader']
        response.subscriptionId = ++nextSubscriptionId
        response.revisedPublishingInterval = 125
        response.revisedLifetimeCount = 1000
        response.revisedMaxKeepAliveCount = 10
        return response
      }
      if (request instanceof CreateMonitoredItemsRequest) {
        const response = new CreateMonitoredItemsResponse()
        response.responseHeader = goodResponseHeader as CreateMonitoredItemsResponse['responseHeader']
        response.results = (
          request.itemsToCreate.map(() => ({ statusCode: StatusCode.Good }))
        ) as CreateMonitoredItemsResponse['results']
        return response
      }
      if (request instanceof DeleteSubscriptionsRequest) {
        const response = new DeleteSubscriptionsResponse()
        response.responseHeader = goodResponseHeader as DeleteSubscriptionsResponse['responseHeader']
        const configuredResults = Array.isArray(deleteResults?.[0])
          ? (deleteResults as number[][]).shift()
          : deleteResults as number[] | undefined
        response.results = configuredResults
          ?? request.subscriptionIds.map(() => StatusCode.Good)
        return response
      }
      if (request instanceof CallRequest) {
        const response = new CallResponse()
        response.responseHeader = goodResponseHeader as CallResponse['responseHeader']
        const result = new CallMethodResult()
        result.statusCode = operationStatus
        result.inputArgumentResults = []
        result.inputArgumentDiagnosticInfos = []
        result.outputArguments = []
        response.results = [result]
        response.diagnosticInfos = []
        return response
      }
      if (request instanceof PublishRequest) {
        return new Promise<PublishResponse>(() => undefined)
      }
      throw new Error(`Unexpected request ${request.constructor.name}`)
    },
  }
  return { channel, requests }
}

const createHandler = (setup: ChannelSetup): SubscriptionHandler => {
  const authToken = NodeId.newNumeric(0, 1)
  return new SubscriptionHandler(
    new SubscriptionService(authToken, setup.channel),
    new MonitoredItemService(authToken, setup.channel),
    1,
    new MethodService(authToken, setup.channel),
  )
}

describe('Subscription lifecycle', () => {
  it('exposes server revisions and calls ConditionRefresh with the subscription id', async () => {
    const setup = createChannel()
    const handler = createHandler(setup)

    const subscription = await handler.subscribe(
      [NodeId.newNumeric(2, 500)],
      vi.fn(),
    )

    expect(subscription).toMatchObject({
      subscriptionId: 41,
      revisedPublishingInterval: 125,
      revisedLifetimeCount: 1000,
      revisedMaxKeepAliveCount: 10,
    })

    await subscription.conditionRefresh()

    const call = setup.requests.find((request) =>
      request instanceof CallRequest,
    ) as CallRequest
    expect(call.methodsToCall[0].objectId).toEqual(NodeId.newNumeric(0, 2782))
    expect(call.methodsToCall[0].methodId).toEqual(NodeId.newNumeric(0, 3875))
    expect(call.methodsToCall[0].inputArguments[0]).toEqual(
      Variant.newFrom({ value: 41, type: 7 }),
    )
  })

  it('checks the ConditionRefresh operation status', async () => {
    const setup = createChannel(0x80000000)
    const subscription = await createHandler(setup).subscribe(
      [NodeId.newNumeric(2, 500)],
      vi.fn(),
    )

    await expect(subscription.conditionRefresh()).rejects.toThrow('ConditionRefresh failed')
  })

  it('deletes and permits resubscribe without letting the stale handle delete the new one', async () => {
    const setup = createChannel()
    const handler = createHandler(setup)
    const first = await handler.subscribe(
      [NodeId.newNumeric(2, 500)],
      vi.fn(),
    )

    await first.delete()
    const second = await handler.subscribeEvent(
      [NodeId.newNumeric(2, 501)],
      vi.fn(),
    )
    await first.delete()

    expect(second.subscriptionId).toBe(42)
    expect(setup.requests.filter((request) =>
      request instanceof DeleteSubscriptionsRequest,
    )).toHaveLength(1)
    await expect(first.conditionRefresh()).rejects.toThrow('no longer active')
    expect(handler.hasActiveSubscription()).toBe(true)
  })

  it('checks DeleteSubscriptions operation results', async () => {
    const badDelete = 0x80000000
    const setup = createChannel(StatusCode.Good, [[badDelete], [StatusCode.Good]])
    const subscription = await createHandler(setup).subscribe(
      [NodeId.newNumeric(2, 500)],
      vi.fn(),
    )

    await expect(subscription.delete()).rejects.toThrow(
      'DeleteSubscriptionsRequest failed for 41',
    )
    await expect(subscription.delete()).resolves.toBeUndefined()
    expect(setup.requests.filter((request) =>
      request instanceof DeleteSubscriptionsRequest,
    )).toHaveLength(2)
  })

  it('does not let a late Publish failure from a deleted subscription stop a new loop', async () => {
    const pendingPublishers: Array<{
      reject: (reason: unknown) => void
    }> = []
    const setup = createChannel()
    const originalIssue = setup.channel.issueServiceRequest.bind(setup.channel)
    setup.channel.issueServiceRequest = async (request) => {
      if (request instanceof PublishRequest) {
        setup.requests.push(request)
        return new Promise<PublishResponse>((_resolve, reject) => {
          pendingPublishers.push({ reject })
        })
      }
      return originalIssue(request)
    }
    const handler = createHandler(setup)
    const oldSubscription = await handler.subscribe(
      [NodeId.newNumeric(2, 500)],
      vi.fn(),
    )
    await oldSubscription.delete()
    await handler.subscribe(
      [NodeId.newNumeric(2, 501)],
      vi.fn(),
    )

    pendingPublishers[0]?.reject(new Error('BadNoSubscription'))
    await Promise.resolve()
    await Promise.resolve()

    expect(handler.hasActiveSubscription()).toBe(true)
    expect(pendingPublishers).toHaveLength(2)
  })
})
