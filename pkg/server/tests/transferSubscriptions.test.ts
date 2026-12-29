/** Unit tests for the TransferSubscriptions service (OPC 10000-4 §5.14.7). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ChannelSecurity,
  type DataChangeNotification,
  ExtensionObject,
  MessageSecurityModeEnum,
  MonitoringModeEnum,
  NodeId,
  PublishRequest,
  type PublishResponse,
  RepublishRequest,
  RequestHeader,
  StatusChangeNotification,
  StatusCode,
  TimestampsToReturnEnum,
  type TransferResult,
  TransferSubscriptionsRequest,
  uaInt32,
  Variant,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import type { Session } from '../src/sessions/session.js'
import type { SubscriptionOwner } from '../src/subscription/subscription.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { makeOwner } from './subscriptionOwner.js'

const INTERVAL_MS = 100
const LIFETIME_COUNT = 15
const UNKNOWN_ID = 0

const nodeId = NodeId.newNumeric(1, 1000)

/** A Publish request, and its response once there is one. */
type Publishing = { response?: PublishResponse }

function makeSecurity(mode: MessageSecurityModeEnum): ChannelSecurity {
  return { mode } as ChannelSecurity
}

const secured: Partial<SubscriptionOwner> = {
  clientApplicationUri: 'urn:client',
  security: makeSecurity(MessageSecurityModeEnum.Sign),
}

function makeServer() {
  const addressSpace = new AddressSpace()
  const variable = addressSpace.addVariable(nodeId, 'Value', NodeId.newNumeric(0, 6), Variant.newFrom(uaInt32(1)))
  const manager = new SubscriptionManager(addressSpace)
  const service = new SubscriptionService(manager)

  const makeHeader = ({ authenticationToken }: SubscriptionOwner): RequestHeader =>
    Object.assign(new RequestHeader(), {
      authenticationToken,
      requestHandle: 1,
      timestamp: new Date(),
      timeoutHint: 0,
      returnDiagnostics: 0,
      auditEntryId: null,
      additionalHeader: ExtensionObject.newEmpty(),
    })

  return {
    manager,
    setValue: (value: number) => variable.setValue(Variant.newFrom(uaInt32(value))),
    create: (owner: SubscriptionOwner) =>
      manager.createSubscription({
        owner,
        requestedPublishingInterval: INTERVAL_MS,
        requestedMaxKeepAliveCount: 5,
        requestedLifetimeCount: LIFETIME_COUNT,
        maxNotificationsPerPublish: 0,
        publishingEnabled: true,
        priority: 0,
      }),
    transfer: (owner: SubscriptionOwner, subscriptionIds: number[], sendInitialValues = false) =>
      service.transferSubscriptions(
        Object.assign(new TransferSubscriptionsRequest(), {
          requestHeader: makeHeader(owner),
          subscriptionIds,
          sendInitialValues,
        }),
        owner as Session,
      ),
    publish: (owner: SubscriptionOwner): Publishing => {
      const request = Object.assign(new PublishRequest(), {
        requestHeader: makeHeader(owner),
        subscriptionAcknowledgements: [],
      })
      const publishing: Publishing = {}
      void service.publish(request, owner.authenticationToken).then((response) => {
        publishing.response = response
      })
      return publishing
    },
    republish: (owner: SubscriptionOwner, subscriptionId: number, retransmitSequenceNumber: number) =>
      service.republish(
        Object.assign(new RepublishRequest(), {
          requestHeader: makeHeader(owner),
          subscriptionId,
          retransmitSequenceNumber,
        }),
        owner.authenticationToken,
      ),
  }
}

type Server = ReturnType<typeof makeServer>

function monitor(
  subscription: ReturnType<Server['create']>,
  { clientHandle = 1, monitoringMode = MonitoringModeEnum.Reporting } = {},
): void {
  subscription.addMonitoredItem({
    nodeId,
    attributeId: AttributeId.Value,
    monitoringMode,
    clientHandle,
    samplingInterval: INTERVAL_MS,
    queueSize: 10,
    discardOldest: true,
    timestampsToReturn: TimestampsToReturnEnum.Both,
  })
}

async function passCycles(count: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(count * INTERVAL_MS)
}

function getStatusCodes({ results }: { results?: (TransferResult | null)[] | null }): (StatusCode | undefined)[] {
  return (results ?? []).map(result => result?.statusCode)
}

function getValues({ response }: Publishing): [clientHandle: number, value: unknown][] {
  return (response?.notificationMessage?.notificationData ?? []).flatMap(({ data }) =>
    (data as DataChangeNotification).monitoredItems.map(
      ({ clientHandle, value }): [number, unknown] => [clientHandle, value.value?.value],
    ))
}

function getStatusChange({ response }: Publishing): StatusCode | undefined {
  const data = response?.notificationMessage?.notificationData?.[0]?.data
  return data instanceof StatusChangeNotification ? data.status : undefined
}

function getSequenceNumber({ response }: Publishing): number | undefined {
  return response?.notificationMessage?.sequenceNumber
}

describe('TransferSubscriptions', () => {
  const oldSession = makeOwner(NodeId.newNumeric(0, 1), secured)
  const newSession = makeOwner(NodeId.newNumeric(0, 2), secured)
  let server: Server

  beforeEach(() => {
    vi.useFakeTimers()
    server = makeServer()
  })

  afterEach(() => {
    server.manager.disposeAll()
    vi.useRealTimers()
  })

  it('continues in the new session with the next message', async () => {
    const subscription = server.create(oldSession)
    monitor(subscription)
    const first = server.publish(oldSession)
    await passCycles(1)
    expect(getSequenceNumber(first)).toBe(1)

    const response = server.transfer(newSession, [subscription.subscriptionId])

    expect(response.responseHeader?.serviceResult).toBe(StatusCode.Good)
    expect(getStatusCodes(response)).toEqual([StatusCode.Good])
    expect(response.results?.[0]?.availableSequenceNumbers).toEqual([1])
    const next = server.publish(newSession)
    server.setValue(2)
    await passCycles(1)
    expect(getValues(next)).toEqual([[1, 2]])
    expect(getSequenceNumber(next)).toBe(2)
  })

  it('delivers what was queued while no session was there', async () => {
    const subscription = server.create(oldSession)
    monitor(subscription)
    server.manager.endSession(oldSession.authenticationToken, { deleteSubscriptions: false })
    await passCycles(2)
    server.setValue(2)
    await passCycles(1)

    expect(getStatusCodes(server.transfer(newSession, [subscription.subscriptionId]))).toEqual([StatusCode.Good])

    const next = server.publish(newSession)
    await passCycles(1)
    expect(getValues(next)).toEqual([[1, 1], [1, 2]])
  })

  it('lets only the new session request the retained messages', async () => {
    const subscription = server.create(oldSession)
    monitor(subscription)
    server.publish(oldSession)
    await passCycles(1)

    server.transfer(newSession, [subscription.subscriptionId])

    const { subscriptionId } = subscription
    expect(server.republish(newSession, subscriptionId, 1).notificationMessage?.sequenceNumber).toBe(1)
    expect(server.republish(oldSession, subscriptionId, 1).responseHeader?.serviceResult).toBe(
      StatusCode.BadSubscriptionIdInvalid,
    )
  })

  it('tells the old session, and answers its other requests if it has no subscription any more', async () => {
    const subscription = server.create(oldSession)
    const requests = [server.publish(oldSession), server.publish(oldSession)]

    server.transfer(newSession, [subscription.subscriptionId])
    await passCycles(0)

    expect(getStatusChange(requests[0])).toBe(StatusCode.GoodSubscriptionTransferred)
    expect(requests[0].response?.subscriptionId).toBe(subscription.subscriptionId)
    expect(requests[1].response?.responseHeader?.serviceResult).toBe(StatusCode.BadNoSubscription)
  })

  it('tells the old session with its next request if none is waiting', async () => {
    const subscription = server.create(oldSession)
    server.transfer(newSession, [subscription.subscriptionId])

    const request = server.publish(oldSession)
    await passCycles(0)

    expect(getStatusChange(request)).toBe(StatusCode.GoodSubscriptionTransferred)
  })

  it('leaves the other subscriptions of the old session alone', async () => {
    const transferred = server.create(oldSession)
    server.create(oldSession)
    server.transfer(newSession, [transferred.subscriptionId])
    server.publish(oldSession)

    const request = server.publish(oldSession)
    await passCycles(1)

    expect(request.response?.responseHeader?.serviceResult).toBe(StatusCode.Good)
    expect(request.response?.subscriptionId).not.toBe(transferred.subscriptionId)
  })

  it('does not end with the old session', async () => {
    const subscription = server.create(oldSession)
    server.transfer(newSession, [subscription.subscriptionId])

    server.manager.endSession(oldSession.authenticationToken, { deleteSubscriptions: true })
    expect(server.manager.count).toBe(1)

    server.manager.endSession(newSession.authenticationToken, { deleteSubscriptions: true })
    expect(server.manager.count).toBe(0)
  })

  it('starts the lifetime again', async () => {
    const subscription = server.create(oldSession)
    await passCycles(LIFETIME_COUNT - 1)
    server.transfer(newSession, [subscription.subscriptionId])

    await passCycles(LIFETIME_COUNT - 1)
    expect(server.manager.count).toBe(1)

    await passCycles(1)
    expect(server.manager.count).toBe(0)
  })

  describe('sendInitialValues', () => {
    async function transferAfterFirstMessage(sendInitialValues: boolean): Promise<Publishing> {
      const subscription = server.create(oldSession)
      monitor(subscription, { clientHandle: 1 })
      monitor(subscription, { clientHandle: 2, monitoringMode: MonitoringModeEnum.Sampling })
      monitor(subscription, { clientHandle: 3, monitoringMode: MonitoringModeEnum.Disabled })
      server.publish(oldSession)
      await passCycles(1)
      server.transfer(newSession, [subscription.subscriptionId], sendInitialValues)
      const next = server.publish(newSession)
      await passCycles(1)
      return next
    }

    it('repeats the last values of the reporting items', async () => {
      expect(getValues(await transferAfterFirstMessage(true))).toEqual([[1, 1]])
    })

    it('does not repeat values without it', async () => {
      expect((await transferAfterFirstMessage(false)).response).toBeUndefined()
    })

    it('does not repeat a value if another one is queued', async () => {
      const subscription = server.create(oldSession)
      monitor(subscription)
      server.transfer(newSession, [subscription.subscriptionId], true)

      const next = server.publish(newSession)
      await passCycles(1)

      expect(getValues(next)).toEqual([[1, 1]])
    })
  })

  describe('results', () => {
    it('refuses an empty list', () => {
      const response = server.transfer(newSession, [])
      expect(response.responseHeader?.serviceResult).toBe(StatusCode.BadNothingToDo)
    })

    it('has a result for each subscription', () => {
      const own = server.create(newSession).subscriptionId
      const other = server.create(oldSession).subscriptionId

      expect(getStatusCodes(server.transfer(newSession, [UNKNOWN_ID, own, other]))).toEqual([
        StatusCode.BadSubscriptionIdInvalid,
        StatusCode.BadNothingToDo,
        StatusCode.Good,
      ])
    })
  })

  describe('access', () => {
    const insecure: Partial<SubscriptionOwner> = { ...secured, security: ChannelSecurity.none }

    it.each<[string, Partial<SubscriptionOwner>, Partial<SubscriptionOwner>, StatusCode]>([
      ['the same user', { userName: 'a' }, { userName: 'a' }, StatusCode.Good],
      ['another user', { userName: 'a' }, { userName: 'b' }, StatusCode.BadUserAccessDenied],
      ['an anonymous user', { ...secured, userName: 'a' }, secured, StatusCode.BadUserAccessDenied],
      ['a user from an anonymous one', secured, { ...secured, userName: 'a' }, StatusCode.BadUserAccessDenied],
      ['the same application', secured, secured, StatusCode.Good],
      ['another application', secured, { ...secured, clientApplicationUri: 'urn:x' }, StatusCode.BadUserAccessDenied],
      ['an application on an insecure channel', secured, insecure, StatusCode.BadUserAccessDenied],
      ['an application that was on an insecure channel', insecure, secured, StatusCode.BadUserAccessDenied],
    ])('decides on %s', async (_, from, to, expected) => {
      const previous = makeOwner(NodeId.newNumeric(0, 11), from)
      const subscription = server.create(previous)

      const results = server.transfer(makeOwner(NodeId.newNumeric(0, 12), to), [subscription.subscriptionId])

      expect(getStatusCodes(results)).toEqual([expected])
      const isStillOwned = server.manager.getOwned(subscription.subscriptionId, previous.authenticationToken)
      expect(isStillOwned !== undefined).toBe(expected !== StatusCode.Good)
    })
  })
})
