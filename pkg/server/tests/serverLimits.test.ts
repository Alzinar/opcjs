/** Unit tests for the limits that the server reports in ServerCapabilities (OPC 10000-5 §6.3.2 and §6.3.11). */

import { afterEach, describe, expect, it } from 'vitest'
import {
  BrowseDescription,
  BrowseDirectionEnum,
  BrowseNextRequest,
  type BrowseNextResponse,
  BrowseRequest,
  type BrowseResponse,
  CallRequest,
  CreateMonitoredItemsRequest,
  type CreateMonitoredItemsResponse,
  DeleteMonitoredItemsRequest,
  ExtensionObject,
  type IOpcType,
  ModifyMonitoredItemsRequest,
  MonitoredItemCreateRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  NodeId,
  QualifiedName,
  ReadRequest,
  ReadValueId,
  RegisterNodesRequest,
  RequestHeader,
  type ResponseHeader,
  ServiceFault,
  SetMonitoringModeRequest,
  SetTriggeringRequest,
  StatusCode,
  TimestampsToReturnEnum,
  TranslateBrowsePathsToNodeIdsRequest,
  UnregisterNodesRequest,
  WriteRequest,
  CreateSubscriptionRequest,
  type CreateSubscriptionResponse,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { ObjectIds } from '../src/addressSpace/wellKnownIds.js'
import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { DEFAULT_SERVER_LIMITS, type ServerLimits } from '../src/configuration/serverLimits.js'
import { OpcUaServer } from '../src/opcUaServer.js'
import { AttributeService } from '../src/services/attributeService.js'
import { DiscoveryService } from '../src/services/discoveryService.js'
import { MethodService } from '../src/services/methodService.js'
import { MonitoredItemService } from '../src/services/monitoredItemService.js'
import { ServiceDispatcher } from '../src/services/serviceDispatcher.js'
import { SessionService } from '../src/services/sessionService.js'
import { SubscriptionService } from '../src/services/subscriptionService.js'
import { ViewService } from '../src/services/viewService.js'
import { SessionManager } from '../src/sessions/sessionManager.js'
import { SubscriptionManager } from '../src/subscription/subscriptionManager.js'
import { makeOwner } from './subscriptionOwner.js'

const { Good, BadTooManyOperations, BadTooManyMonitoredItems, BadTooManySubscriptions, BadNoContinuationPoints } = StatusCode
const { BadContinuationPointInvalid } = StatusCode
const CHANNEL_ID = 1
const serverId = NodeId.newNumeric(0, ObjectIds.Server)

let manager: SubscriptionManager | undefined
afterEach(() => manager?.disposeAll())

/** The services of a server with these limits. */
function makeServer(limits: Partial<ServerLimits>) {
  const configuration = ConfigurationServer.getSimple('TestServer', 'test')
  configuration.limits = { ...DEFAULT_SERVER_LIMITS, ...limits }
  const addressSpace = new AddressSpace()
  const sessions = new SessionManager(configuration)
  const subscriptions = new SubscriptionManager(addressSpace, configuration.limits)
  manager = subscriptions
  const dispatcher = new ServiceDispatcher(
    sessions,
    new SessionService(sessions, configuration, [], subscriptions),
    new AttributeService(addressSpace, subscriptions),
    new DiscoveryService(configuration, []),
    new SubscriptionService(subscriptions),
    new MonitoredItemService(subscriptions),
    new ViewService(addressSpace, configuration.limits),
    new MethodService(addressSpace),
    configuration.limits,
  )

  /** Opens a Session, and returns a function that sends its requests. */
  const connect = () => {
    const session = sessions.createSession(CHANNEL_ID, 60_000)
    session.isActivated = true
    const send = async <T extends { responseHeader: ResponseHeader }>(request: IOpcType, fields: object): Promise<T> => {
      const requestHeader = Object.assign(new RequestHeader(), {
        authenticationToken: session.authenticationToken,
        requestHandle: 1,
        timestamp: new Date(),
        timeoutHint: 0,
        additionalHeader: ExtensionObject.newEmpty(),
      })
      return (await dispatcher.dispatch(Object.assign(request, { requestHeader, ...fields }), CHANNEL_ID)) as unknown as T
    }
    const createSubscription = () => send<CreateSubscriptionResponse>(new CreateSubscriptionRequest(), {
      requestedPublishingInterval: 1000,
      requestedLifetimeCount: 3000,
      requestedMaxKeepAliveCount: 1000,
      maxNotificationsPerPublish: 0,
      publishingEnabled: true,
      priority: 0,
    })
    /** Returns the StatusCodes of the items. */
    const createItems = async (subscriptionId: number, nodeIds: NodeId[]) => {
      const response = await send<CreateMonitoredItemsResponse>(new CreateMonitoredItemsRequest(), {
        subscriptionId,
        timestampsToReturn: TimestampsToReturnEnum.Both,
        itemsToCreate: nodeIds.map(nodeId => Object.assign(new MonitoredItemCreateRequest(), {
          itemToMonitor: Object.assign(new ReadValueId(), {
            nodeId, attributeId: AttributeId.BrowseName, indexRange: '', dataEncoding: new QualifiedName(0, ''),
          }),
          monitoringMode: MonitoringModeEnum.Reporting,
          requestedParameters: Object.assign(new MonitoringParameters(), {
            clientHandle: 1, samplingInterval: 1000, queueSize: 1, discardOldest: true, filter: ExtensionObject.newEmpty(),
          }),
        })),
      })
      return response.results
    }
    const browse = (count: number) => send<BrowseResponse>(new BrowseRequest(), {
      requestedMaxReferencesPerNode: 1,
      nodesToBrowse: Array.from({ length: count }, () => Object.assign(new BrowseDescription(), {
        nodeId: serverId, browseDirection: BrowseDirectionEnum.Forward, includeSubtypes: true, nodeClassMask: 0, resultMask: 63,
      })),
    })
    const browseNext = async (...continuationPoints: (Uint8Array | null | undefined)[]) =>
      (await send<BrowseNextResponse>(new BrowseNextRequest(), { continuationPoints, releaseContinuationPoints: false }))
        .results.map(({ statusCode }) => statusCode)
    return { session, send, createSubscription, createItems, browse, browseNext }
  }
  return { subscriptions, connect }
}

const getStatusCodes = (results: { statusCode: StatusCode }[]) => results.map(({ statusCode }) => statusCode)

describe('operations per request', () => {
  const requests: [keyof ServerLimits, string, () => IOpcType, string][] = [
    ['maxNodesPerRead', 'Read', () => new ReadRequest(), 'nodesToRead'],
    ['maxNodesPerWrite', 'Write', () => new WriteRequest(), 'nodesToWrite'],
    ['maxNodesPerMethodCall', 'Call', () => new CallRequest(), 'methodsToCall'],
    ['maxNodesPerBrowse', 'Browse', () => new BrowseRequest(), 'nodesToBrowse'],
    ['maxNodesPerBrowse', 'BrowseNext', () => new BrowseNextRequest(), 'continuationPoints'],
    ['maxNodesPerRegisterNodes', 'RegisterNodes', () => new RegisterNodesRequest(), 'nodesToRegister'],
    ['maxNodesPerRegisterNodes', 'UnregisterNodes', () => new UnregisterNodesRequest(), 'nodesToUnregister'],
    ['maxNodesPerTranslateBrowsePathsToNodeIds', 'TranslateBrowsePathsToNodeIds', () => new TranslateBrowsePathsToNodeIdsRequest(), 'browsePaths'],
    ['maxMonitoredItemsPerCall', 'CreateMonitoredItems', () => new CreateMonitoredItemsRequest(), 'itemsToCreate'],
    ['maxMonitoredItemsPerCall', 'ModifyMonitoredItems', () => new ModifyMonitoredItemsRequest(), 'itemsToModify'],
    ['maxMonitoredItemsPerCall', 'DeleteMonitoredItems', () => new DeleteMonitoredItemsRequest(), 'monitoredItemIds'],
    ['maxMonitoredItemsPerCall', 'SetMonitoringMode', () => new SetMonitoringModeRequest(), 'monitoredItemIds'],
    ['maxMonitoredItemsPerCall', 'SetTriggering', () => new SetTriggeringRequest(), 'linksToAdd'],
  ]

  it.each(requests)('%s applies to %s', async (limit, _service, makeRequest, field) => {
    const { send } = makeServer({ [limit]: 2 }).connect()
    // The elements do not matter: only a request that is not refused as a whole looks at them.
    const operations = (count: number) => ({ [field]: new Array(count).fill(null) })

    const refused = await send(makeRequest(), operations(3))
    expect(refused).toBeInstanceOf(ServiceFault)
    expect(refused.responseHeader.serviceResult).toBe(BadTooManyOperations)
    expect(refused.responseHeader.requestHandle).toBe(1)

    const allowed = await send(makeRequest(), operations(2)).catch(() => undefined)
    expect(allowed?.responseHeader.serviceResult).not.toBe(BadTooManyOperations)
  })

  // The services of monitored items check the subscription first, see monitoredItems.test.ts.
  it.each(requests.filter(([limit]) => limit !== 'maxMonitoredItemsPerCall'))(
    'are required (%s): %s without any returns BadNothingToDo', async (_limit, _service, makeRequest, field) => {
      const { send } = makeServer({}).connect()
      for (const operations of [[], null]) {
        const { responseHeader } = await send(makeRequest(), { [field]: operations })
        expect(responseHeader).toMatchObject({ serviceResult: StatusCode.BadNothingToDo, requestHandle: 1 })
      }
    },
  )

  it('counts all links of SetTriggering', async () => {
    const { send } = makeServer({ maxMonitoredItemsPerCall: 3 }).connect()
    const response = await send(new SetTriggeringRequest(), { linksToAdd: [1, 2], linksToRemove: [3, 4] })
    expect(response.responseHeader.serviceResult).toBe(BadTooManyOperations)
  })
})

describe('subscriptions', () => {
  it('are limited per session', async () => {
    const { connect } = makeServer({ maxSubscriptionsPerSession: 2 })
    const [first, second] = [connect(), connect()]
    for (const expected of [Good, Good, BadTooManySubscriptions]) {
      expect((await first.createSubscription()).responseHeader.serviceResult).toBe(expected)
    }
    expect((await second.createSubscription()).responseHeader.serviceResult).toBe(Good)
  })

  it('are limited for all sessions together, until one is deleted', async () => {
    const { connect, subscriptions } = makeServer({ maxSubscriptions: 2 })
    const [first, second] = [connect(), connect()]
    const { subscriptionId } = await first.createSubscription()
    await second.createSubscription()
    expect((await second.createSubscription()).responseHeader.serviceResult).toBe(BadTooManySubscriptions)

    subscriptions.deleteSubscription(subscriptionId)
    expect((await second.createSubscription()).responseHeader.serviceResult).toBe(Good)
  })

  it('are not transferred to a session that has too many', () => {
    const { subscriptions } = makeServer({ maxSubscriptionsPerSession: 1 })
    const [from, to] = [1, 2].map(id => makeOwner(NodeId.newNumeric(0, id), { userName: 'user' }))
    const parameters = {
      requestedPublishingInterval: 1000, requestedMaxKeepAliveCount: 10, requestedLifetimeCount: 30,
      maxNotificationsPerPublish: 0, publishingEnabled: true, priority: 0,
    }
    const { subscriptionId } = subscriptions.createSubscription({ owner: from, ...parameters })
    const own = subscriptions.createSubscription({ owner: to, ...parameters })
    expect(subscriptions.transferSubscription(subscriptionId, to, false).statusCode).toBe(BadTooManySubscriptions)
    expect(subscriptions.get(subscriptionId)?.owner).toBe(from)

    subscriptions.deleteSubscription(own.subscriptionId)
    expect(subscriptions.transferSubscription(subscriptionId, to, false).statusCode).toBe(Good)
  })
})

describe('monitored items', () => {
  it('are limited per subscription, and items that fail do not count', async () => {
    const { connect } = makeServer({ maxMonitoredItemsPerSubscription: 2 })
    const { createSubscription, createItems } = connect()
    const [a, b] = [await createSubscription(), await createSubscription()]
    const unknownId = NodeId.newNumeric(0, 999_999)

    expect(getStatusCodes(await createItems(a.subscriptionId, [serverId, unknownId, serverId, serverId])))
      .toEqual([Good, StatusCode.BadNodeIdUnknown, Good, BadTooManyMonitoredItems])
    expect(getStatusCodes(await createItems(b.subscriptionId, [serverId]))).toEqual([Good])
  })

  it('are limited for all subscriptions together, until some are deleted', async () => {
    const { connect } = makeServer({ maxMonitoredItems: 3 })
    const { send, createSubscription, createItems } = connect()
    const [a, b] = [await createSubscription(), await createSubscription()]
    const [item] = await createItems(a.subscriptionId, [serverId, serverId])
    expect(getStatusCodes(await createItems(b.subscriptionId, [serverId, serverId]))).toEqual([Good, BadTooManyMonitoredItems])

    await send(new DeleteMonitoredItemsRequest(), { subscriptionId: a.subscriptionId, monitoredItemIds: [item.monitoredItemId] })
    expect(getStatusCodes(await createItems(b.subscriptionId, [serverId]))).toEqual([Good])
  })
})

describe('continuation points (OPC 10000-4 §7.9)', () => {
  it('are limited per request', async () => {
    const { results } = await makeServer({ maxBrowseContinuationPoints: 2 }).connect().browse(3)
    expect(getStatusCodes(results)).toEqual([Good, Good, BadNoContinuationPoints])
    expect(results[2].references).toEqual([])
  })

  it('of prior requests end if a new request needs them, starting with the oldest', async () => {
    const { session, browse, browseNext } = makeServer({ maxBrowseContinuationPoints: 2 }).connect()
    const { results: [first, second] } = await browse(2)
    const { results: [third] } = await browse(1)
    expect(session.continuationPoints.size).toBe(2)
    expect(await browseNext(first.continuationPoint)).toEqual([BadContinuationPointInvalid])
    expect(await browseNext(second.continuationPoint, third.continuationPoint)).toEqual([Good, Good])
    expect(session.continuationPoints.size).toBe(2)
  })
})

describe('configuration', () => {
  it('reports the limits that apply', async () => {
    const limits: ServerLimits = {
      maxNodesPerRead: 1,
      maxNodesPerWrite: 2,
      maxNodesPerMethodCall: 3,
      maxNodesPerBrowse: 4,
      maxNodesPerRegisterNodes: 5,
      maxNodesPerTranslateBrowsePathsToNodeIds: 6,
      maxMonitoredItemsPerCall: 7,
      maxSubscriptions: 8,
      maxSubscriptionsPerSession: 9,
      maxMonitoredItems: 10,
      maxMonitoredItemsPerSubscription: 11,
      maxBrowseContinuationPoints: 12,
    }
    const server = new OpcUaServer({ productName: 'TestServer', port: 0, limits })
    const addressSpace = new AddressSpace()
    server.addressSpace = addressSpace
    await server.start()
    await server.stop()
    const ids = [11705, 11707, 11709, 11710, 11711, 11712, 11714, 24096, 24098, 24097, 24104, 2735]
    expect(ids.map(id => addressSpace.read(NodeId.newNumeric(0, id), AttributeId.Value).value?.value)).toEqual(Object.values(limits))
  })

  it('keeps the defaults of limits that are omitted', () => {
    const { limits } = ConfigurationServer.fromOptions({ productName: 'TestServer', limits: { maxNodesPerRead: 5 } })
    expect(limits).toEqual({ ...DEFAULT_SERVER_LIMITS, maxNodesPerRead: 5 })
    expect(DEFAULT_SERVER_LIMITS.maxNodesPerRead).toBe(1000)
  })

  it.each([
    { maxNodesPerRead: 0 }, { maxSubscriptions: 1.5 }, { maxMonitoredItems: Infinity }, { maxBrowseContinuationPoints: 65_536 },
  ])('does not start with the invalid limit %o', async (limits) => {
    const server = new OpcUaServer({ productName: 'TestServer', port: 0, limits })
    await expect(server.start()).rejects.toThrow(RangeError)
    expect(server.isRunning).toBe(false)
  })
})
