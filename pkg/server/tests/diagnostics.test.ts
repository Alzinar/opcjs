/** Unit tests for the server diagnostics (OPC 10000-5 §6.3.3 to §6.3.5) and `returnDiagnostics` (OPC 10000-4 §7.32). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ActivateSessionRequest,
  AnonymousIdentityToken,
  ApplicationDescription,
  BrowseDescription,
  BrowseDirectionEnum,
  BrowseRequest,
  type BrowseResponse,
  BrowseResultMaskEnum,
  CallMethodRequest,
  CallRequest,
  type CallResponse,
  ChannelSecurity,
  CloseSessionRequest,
  CreateSessionRequest,
  type CreateSessionResponse,
  CreateSubscriptionRequest,
  type CreateSubscriptionResponse,
  DataValue,
  DeleteSubscriptionsRequest,
  ExtensionObject,
  findSecurityPolicy,
  type IOpcType,
  MessageSecurityModeEnum,
  ModifySubscriptionRequest,
  NodeId,
  ReadRequest,
  type ReadResponse,
  ReadValueId,
  RequestHeader,
  type ResponseHeader,
  resolveDiagnosticInfo,
  SECURITY_POLICY_BASIC256SHA256_URI,
  type ServerDiagnosticsSummaryDataType,
  type SessionDiagnosticsDataType,
  type SessionSecurityDiagnosticsDataType,
  SetPublishingModeRequest,
  SignatureData,
  StatusCode,
  type SubscriptionDiagnosticsDataType,
  TransferSubscriptionsRequest,
  Variant,
  WellKnownRoles,
  WriteRequest,
  type WriteResponse,
  WriteValue,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { ObjectIds, ReferenceTypeIds } from '../src/addressSpace/wellKnownIds.js'
import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import { ServerDiagnostics } from '../src/diagnostics/serverDiagnostics.js'
import { MethodError } from '../src/methods/methodError.js'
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

const ENDPOINT_URL = 'opc.wss://localhost:4840/opcua'
const SESSION_TIMEOUT_MS = 60_000

const ns0 = (id: number): NodeId => NodeId.newNumeric(0, id)
const SUMMARY = ns0(ObjectIds.ServerDiagnostics_ServerDiagnosticsSummary)
const SUBSCRIPTIONS = ns0(ObjectIds.ServerDiagnostics_SubscriptionDiagnosticsArray)
const SESSIONS_SUMMARY = ns0(ObjectIds.ServerDiagnostics_SessionsDiagnosticsSummary)
const SESSIONS = ns0(ObjectIds.SessionsDiagnosticsSummary_SessionDiagnosticsArray)
const SECURITY_OF_SESSIONS = ns0(ObjectIds.SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray)
const ENABLED_FLAG = ns0(ObjectIds.ServerDiagnostics_EnabledFlag)
const UNKNOWN_NODE = NodeId.newString(1, 'missing')
const METHOD = NodeId.newString(1, 'Method')

const ALL_DIAGNOSTICS = 0x3ff
const SERVICE_TEXT = 0x02
const OPERATION_TEXT = 0x40
const OPERATION_INFO = 0x80

const encrypted = Object.assign(Object.create(ChannelSecurity.prototype) as ChannelSecurity, {
  policy: findSecurityPolicy(SECURITY_POLICY_BASIC256SHA256_URI),
  mode: MessageSecurityModeEnum.SignAndEncrypt,
})

type SessionIds = { sessionId: NodeId; token: NodeId }

function makeServer({ enableDiagnostics = true, isAdministrator = false } = {}) {
  const config = ConfigurationServer.getSimple('TestServer', 'test')
  if (isAdministrator) {
    config.assignRoles = () => [WellKnownRoles.SecurityAdmin]
  }
  const addressSpace = new AddressSpace()
  addressSpace.addMethod(METHOD, 'Method')
  const sessionManager = new SessionManager(config)
  const subscriptionManager = new SubscriptionManager(addressSpace)
  sessionManager.onSessionExpired = token => subscriptionManager.endSession(token, { deleteSubscriptions: false })
  const diagnostics = new ServerDiagnostics(sessionManager, subscriptionManager, () => addressSpace.getViewCount())
  const unwire = addressSpace.wireDiagnostics(diagnostics, enableDiagnostics)
  const dispatcher = new ServiceDispatcher(
    sessionManager,
    new SessionService(sessionManager, config, [ENDPOINT_URL], subscriptionManager, diagnostics),
    new AttributeService(addressSpace, subscriptionManager),
    new DiscoveryService(config, [ENDPOINT_URL]),
    new SubscriptionService(subscriptionManager),
    new MonitoredItemService(subscriptionManager),
    new ViewService(addressSpace),
    new MethodService(addressSpace),
    undefined,
    diagnostics,
  )

  const send = async <T extends IOpcType>(
    request: IOpcType, token = new NodeId(), returnDiagnostics = 0,
  ): Promise<T> => {
    const requestHeader = Object.assign(new RequestHeader(), {
      authenticationToken: token,
      requestHandle: 1,
      timestamp: new Date(),
      timeoutHint: 0,
      returnDiagnostics,
      auditEntryId: null,
      additionalHeader: ExtensionObject.newEmpty(),
    })
    return await dispatcher.dispatch(Object.assign(request, { requestHeader }), 1) as T
  }

  const createSession = async (sessionName: string): Promise<SessionIds> => {
    const { sessionId, authenticationToken } = await send<CreateSessionResponse>(
      Object.assign(new CreateSessionRequest(), {
        clientDescription: Object.assign(new ApplicationDescription(), { applicationUri: 'urn:client' }),
        endpointUrl: ENDPOINT_URL,
        sessionName,
        requestedSessionTimeout: SESSION_TIMEOUT_MS,
        maxResponseMessageSize: 1000,
      }),
    )
    return { sessionId, token: authenticationToken }
  }

  const activate = (token: NodeId, policyId = 'anonymous'): Promise<IOpcType> =>
    send(Object.assign(new ActivateSessionRequest(), {
      clientSignature: new SignatureData(),
      localeIds: ['de'],
      userIdentityToken: ExtensionObject.newBinary(Object.assign(new AnonymousIdentityToken(), { policyId })),
      userTokenSignature: new SignatureData(),
    }), token)

  const read = async (token: NodeId, nodeId: NodeId): Promise<DataValue> => {
    const request = Object.assign(new ReadRequest(), {
      nodesToRead: [Object.assign(new ReadValueId(), { nodeId, attributeId: AttributeId.Value })],
    })
    return (await send<ReadResponse>(request, token)).results[0]
  }

  return {
    addressSpace,
    unwire,
    send,
    createSession,
    activate,
    read,
    connect: async (sessionName: string, security = ChannelSecurity.none): Promise<SessionIds> => {
      const ids = await createSession(sessionName)
      await activate(ids.token)
      // Avoids the signatures of a real login on such a channel.
      Object.assign(sessionManager.getSession(ids.token) ?? {}, { security })
      return ids
    },
    /** Reads a structure, or an array of them. */
    readData: async <T>(token: NodeId, nodeId: NodeId): Promise<T> => {
      const { value } = await read(token, nodeId)
      const content = value?.value
      return (Array.isArray(content)
        ? content.map(element => (element as ExtensionObject).data)
        : (content as ExtensionObject).data) as T
    },
    setEnabled: (token: NodeId, isEnabled: boolean): Promise<WriteResponse> =>
      send<WriteResponse>(Object.assign(new WriteRequest(), {
        nodesToWrite: [Object.assign(new WriteValue(), {
          nodeId: ENABLED_FLAG, attributeId: AttributeId.Value, value: new DataValue(Variant.newFrom(isEnabled)),
        })],
      }), token),
    subscribe: async (token: NodeId, requestedPublishingInterval = 1000): Promise<number> =>
      (await send<CreateSubscriptionResponse>(Object.assign(new CreateSubscriptionRequest(), {
        requestedPublishingInterval,
        requestedLifetimeCount: 1000,
        requestedMaxKeepAliveCount: 10,
        maxNotificationsPerPublish: 7,
        publishingEnabled: true,
        priority: 3,
      }), token)).subscriptionId,
    browse: async (token: NodeId, nodeId: NodeId): Promise<string[]> => {
      const response = await send<BrowseResponse>(Object.assign(new BrowseRequest(), {
        view: undefined,
        requestedMaxReferencesPerNode: 0,
        nodesToBrowse: [Object.assign(new BrowseDescription(), {
          nodeId,
          browseDirection: BrowseDirectionEnum.Forward,
          referenceTypeId: ns0(ReferenceTypeIds.HasComponent),
          includeSubtypes: true,
          nodeClassMask: 0,
          resultMask: BrowseResultMaskEnum.All,
        })],
      }), token)
      return (response.results[0].references ?? []).map(({ browseName }) => browseName.name ?? '')
    },
  }
}

type Server = ReturnType<typeof makeServer>

const getSummary = (server: Server, token: NodeId): Promise<ServerDiagnosticsSummaryDataType> =>
  server.readData(token, SUMMARY)
const getSession = (server: Server, { sessionId, token }: SessionIds): Promise<SessionDiagnosticsDataType> =>
  server.readData(token, child(sessionId, 'SessionDiagnostics'))
const getSubscriptions = (server: Server, token: NodeId): Promise<SubscriptionDiagnosticsDataType[]> =>
  server.readData(token, SUBSCRIPTIONS)

function child(parent: NodeId, name: string): NodeId {
  return NodeId.newString(parent.namespace, `${String(parent.identifier)}.${name}`)
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('EnabledFlag', () => {
  it('is false by default, and then nothing is counted and no session is shown', async () => {
    const server = makeServer({ enableDiagnostics: false })
    const session = await server.connect('A')
    await server.subscribe(session.token)

    expect((await server.read(session.token, ENABLED_FLAG)).value?.value).toBe(false)
    expect(await getSummary(server, session.token)).toMatchObject({
      currentSessionCount: 1, cumulatedSessionCount: 0, cumulatedSubscriptionCount: 0,
    })
    expect(await server.readData(session.token, SESSIONS)).toEqual([])
    expect(await getSubscriptions(server, session.token)).toEqual([])
    expect(await server.browse(session.token, SESSIONS_SUMMARY)).not.toContain('A')
    expect((await server.read(session.token, session.sessionId)).statusCode).toBe(StatusCode.BadNodeIdUnknown)
  })

  it('shows the existing sessions and subscriptions as soon as a client enables it', async () => {
    const server = makeServer({ enableDiagnostics: false })
    const session = await server.connect('A')
    const subscriptionId = await server.subscribe(session.token)

    expect((await server.setEnabled(session.token, true)).results).toEqual([StatusCode.Good])

    expect(await server.browse(session.token, SESSIONS_SUMMARY)).toContain('A')
    expect(await server.browse(session.token, SUBSCRIPTIONS)).toEqual([String(subscriptionId)])
    expect(await getSummary(server, session.token)).toMatchObject({
      cumulatedSessionCount: 1, cumulatedSubscriptionCount: 1,
    })
  })

  it('keeps the counters when it is disabled, and resets them when it is enabled again', async () => {
    const server = makeServer()
    const session = await server.connect('A')
    await server.activate(session.token, 'unknown policy')
    expect(await getSummary(server, session.token)).toMatchObject({ rejectedRequestsCount: 1 })

    await server.setEnabled(session.token, false)
    await server.activate(session.token, 'unknown policy')
    expect(await getSummary(server, session.token)).toMatchObject({ rejectedRequestsCount: 1 })
    expect(await server.browse(session.token, SESSIONS_SUMMARY)).not.toContain('A')

    await server.setEnabled(session.token, true)
    expect(await getSummary(server, session.token)).toMatchObject({ rejectedRequestsCount: 0, cumulatedSessionCount: 1 })
    expect((await getSession(server, session)).readCount).toMatchObject({ totalCount: 2, errorCount: 0 })
  })

  it('leaves no nodes and no sessions behind when the server stops', async () => {
    const server = makeServer()
    const { token, sessionId } = await server.connect('A')
    await server.subscribe(token)

    server.unwire()

    expect(server.addressSpace.getNode(sessionId)).toBeUndefined()
    expect(await server.browse(token, SUBSCRIPTIONS)).toEqual([])
    expect(await server.browse(token, SESSIONS)).toEqual([])
    expect(await getSummary(server, token)).toMatchObject({ currentSessionCount: 0 })
  })
})

describe('ServerDiagnosticsSummary', () => {
  it('counts sessions, subscriptions and rejected requests', async () => {
    const server = makeServer()
    const first = await server.connect('A')
    const second = await server.connect('B')
    await server.subscribe(first.token, 1000)
    await server.subscribe(first.token, 1000)
    await server.subscribe(second.token, 2000)
    // One error of a login, and one that has nothing to do with security.
    await server.activate(second.token, 'unknown policy')
    await server.send(Object.assign(new CallRequest(), { methodsToCall: [] }), first.token)
    await server.send(Object.assign(new CloseSessionRequest(), { deleteSubscriptions: true }), second.token)

    expect(await getSummary(server, first.token)).toMatchObject({
      serverViewCount: server.addressSpace.getViewCount(),
      currentSessionCount: 1,
      cumulatedSessionCount: 2,
      rejectedSessionCount: 1,
      securityRejectedSessionCount: 1,
      sessionTimeoutCount: 0,
      sessionAbortCount: 0,
      currentSubscriptionCount: 2,
      cumulatedSubscriptionCount: 3,
      publishingIntervalCount: 1,
      rejectedRequestsCount: 2,
      securityRejectedRequestsCount: 1,
    })
  })

  it('counts sessions that time out, and removes their nodes', async () => {
    const server = makeServer()
    const { sessionId } = await server.connect('A')

    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS + 1)
    const { token } = await server.connect('B')

    expect(await getSummary(server, token)).toMatchObject({ sessionTimeoutCount: 1, currentSessionCount: 1 })
    expect(server.addressSpace.getNode(sessionId)).toBeUndefined()
  })

  it('has a variable with the same value for each field', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    const count = await server.read(token, ns0(ObjectIds.ServerDiagnosticsSummary_CumulatedSessionCount))
    expect(count.value?.value).toBe(1)
  })
})

describe('the diagnostics of a session', () => {
  it('are found with the sessionId, and describe the client and its requests', async () => {
    const server = makeServer()
    const session = await server.connect('A')
    await server.subscribe(session.token)
    await server.send(Object.assign(new CallRequest(), { methodsToCall: [] }), session.token)

    const diagnostics = await getSession(server, session)
    expect(diagnostics).toMatchObject({
      sessionName: 'A',
      endpointUrl: ENDPOINT_URL,
      localeIds: ['de'],
      maxResponseMessageSize: 1000,
      actualSessionTimeout: SESSION_TIMEOUT_MS,
      currentSubscriptionsCount: 1,
      currentMonitoredItemsCount: 0,
      unauthorizedRequestCount: 0,
      createSubscriptionCount: { totalCount: 1, errorCount: 0 },
      callCount: { totalCount: 1, errorCount: 1 },
      readCount: { totalCount: 1, errorCount: 0 },
      writeCount: { totalCount: 0, errorCount: 0 },
      // ActivateSession has no own counter.
      totalRequestCount: { totalCount: 4, errorCount: 1 },
    })
    expect(diagnostics.sessionId.toString()).toBe(session.sessionId.toString())
    expect(await server.readData<SessionDiagnosticsDataType[]>(session.token, SESSIONS)).toHaveLength(1)
  })

  it('can be encoded, together with those of its fields', async () => {
    const server = makeServer({ isAdministrator: true })
    const { sessionId, token } = await server.connect('A', encrypted)
    const subscriptionId = await server.subscribe(token)
    const structures = [
      child(sessionId, 'SessionDiagnostics'),
      child(sessionId, 'SessionSecurityDiagnostics'),
      NodeId.newString(1, `ServerDiagnostics.Subscription.${subscriptionId}`),
    ]
    for (const nodeId of structures) {
      const structure = await server.readData<Record<string, unknown>>(token, nodeId)
      const fields = server.addressSpace.getNode(nodeId)?.getReferences().filter(({ isForward, referenceTypeId }) =>
        isForward && referenceTypeId.identifier === ReferenceTypeIds.HasComponent) ?? []
      expect(fields).toHaveLength(Object.keys(structure).length)
      for (const { targetNodeId } of fields) {
        const { statusCode, value } = await server.read(token, targetNodeId)
        expect([targetNodeId.toString(), statusCode ?? StatusCode.Good, value === undefined])
          .toEqual([targetNodeId.toString(), StatusCode.Good, false])
      }
    }
  })

  it('disappear with the session', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    const closed = await server.connect('B')
    expect(await server.browse(token, SESSIONS_SUMMARY)).toEqual(expect.arrayContaining(['A', 'B']))

    await server.send(Object.assign(new CloseSessionRequest(), { deleteSubscriptions: true }), closed.token)

    expect(await server.browse(token, SESSIONS_SUMMARY)).not.toContain('B')
    expect(await server.browse(token, SESSIONS)).toHaveLength(1)
    expect(server.addressSpace.getNode(closed.sessionId)).toBeUndefined()
  })
})

describe('the security diagnostics', () => {
  const getNodes = ({ sessionId }: SessionIds): NodeId[] => [
    SECURITY_OF_SESSIONS,
    child(sessionId, 'SessionSecurityDiagnostics'),
    child(child(sessionId, 'SessionSecurityDiagnostics'), 'ClientUserIdOfSession'),
    child(sessionId, 'CurrentRoleIds'),
  ]

  it('are readable for a SecurityAdmin on an encrypted channel', async () => {
    const server = makeServer({ isAdministrator: true })
    const session = await server.connect('A', encrypted)
    const [security] = await server.readData<SessionSecurityDiagnosticsDataType[]>(
      session.token, SECURITY_OF_SESSIONS,
    )
    expect(security).toMatchObject({
      authenticationMechanism: 'Anonymous',
      transportProtocol: 'opc.wss',
      encoding: 'UA Binary',
      securityMode: MessageSecurityModeEnum.SignAndEncrypt,
      clientUserIdHistory: [null],
    })
    const roles = await server.read(session.token, child(session.sessionId, 'CurrentRoleIds'))
    expect(String(roles.value?.value)).toContain(WellKnownRoles.SecurityAdmin.toString())
  })

  it.each([
    ['anybody else', false, encrypted],
    ['a SecurityAdmin without encryption', true, ChannelSecurity.none],
  ])('are hidden from %s', async (_, isAdministrator, security) => {
    const server = makeServer({ isAdministrator })
    const session = await server.connect('A', security)
    for (const nodeId of getNodes(session)) {
      const { statusCode, value } = await server.read(session.token, nodeId)
      expect(statusCode).not.toBe(StatusCode.Good)
      expect(statusCode).toBeDefined()
      expect(value?.value ?? undefined).toBeUndefined()
    }
    expect(await server.browse(session.token, session.sessionId)).toEqual(
      expect.not.arrayContaining(['SessionSecurityDiagnostics']),
    )
  })
})

describe('the diagnostics of a subscription', () => {
  it('contain its settings and count its changes', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    const subscriptionId = await server.subscribe(token)
    for (const publishingEnabled of [false, false, true]) {
      await server.send(
        Object.assign(new SetPublishingModeRequest(), { publishingEnabled, subscriptionIds: [subscriptionId] }), token,
      )
    }
    await server.send(Object.assign(new ModifySubscriptionRequest(), {
      subscriptionId,
      requestedPublishingInterval: 2000,
      requestedLifetimeCount: 1000,
      requestedMaxKeepAliveCount: 10,
      maxNotificationsPerPublish: 8,
      priority: 4,
    }), token)

    expect(await getSubscriptions(server, token)).toEqual([expect.objectContaining({
      subscriptionId,
      priority: 4,
      publishingInterval: 2000,
      maxNotificationsPerPublish: 8,
      publishingEnabled: true,
      modifyCount: 1,
      disableCount: 1,
      enableCount: 1,
      monitoredItemCount: 0,
    })])
  })

  it('count a cycle without a Publish request', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    await server.subscribe(token)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await getSubscriptions(server, token)).toMatchObject([{ latePublishRequestCount: 1, publishRequestCount: 0 }])
  })

  it('move to the other session with a transfer, and disappear with the subscription', async () => {
    const server = makeServer()
    // Only a client that is known by its certificate may transfer the subscription of another session.
    const from = await server.connect('A', encrypted)
    const to = await server.connect('B', encrypted)
    const subscriptionId = await server.subscribe(from.token)
    const browseArray = ({ sessionId }: SessionIds): Promise<string[]> =>
      server.browse(to.token, child(sessionId, 'SubscriptionDiagnosticsArray'))
    expect(await browseArray(from)).toEqual([String(subscriptionId)])

    await server.send(Object.assign(new TransferSubscriptionsRequest(), {
      subscriptionIds: [subscriptionId], sendInitialValues: false,
    }), to.token)

    const [diagnostics] = await getSubscriptions(server, to.token)
    expect(diagnostics).toMatchObject({
      transferRequestCount: 1, transferredToSameClientCount: 1, transferredToAltClientCount: 0,
    })
    expect(diagnostics.sessionId.toString()).toBe(to.sessionId.toString())
    expect(await browseArray(from)).toEqual([])
    expect(await browseArray(to)).toEqual([String(subscriptionId)])

    await server.send(Object.assign(new DeleteSubscriptionsRequest(), { subscriptionIds: [subscriptionId] }), to.token)
    expect(await browseArray(to)).toEqual([])
    expect(await getSubscriptions(server, to.token)).toEqual([])
  })
})

describe('returnDiagnostics', () => {
  type Response = IOpcType & { responseHeader: ResponseHeader }

  const readUnknown = (server: Server, token: NodeId, mask: number): Promise<ReadResponse> =>
    server.send<ReadResponse>(Object.assign(new ReadRequest(), {
      nodesToRead: [SUMMARY, UNKNOWN_NODE, UNKNOWN_NODE].map(nodeId =>
        Object.assign(new ReadValueId(), { nodeId, attributeId: AttributeId.Value })),
    }), token, mask)

  it('gets no diagnostics unless it asks for them, or if there is no error', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    for (const mask of [0, SERVICE_TEXT]) {
      const { diagnosticInfos, responseHeader } = await readUnknown(server, token, mask)
      expect(diagnosticInfos).toEqual([])
      expect(responseHeader.stringTable).toEqual([])
    }
    const response = await server.send<ReadResponse>(Object.assign(new ReadRequest(), {
      nodesToRead: [Object.assign(new ReadValueId(), { nodeId: SUMMARY, attributeId: AttributeId.Value })],
    }), token, ALL_DIAGNOSTICS)
    expect(response.diagnosticInfos).toEqual([])
  })

  it('explains the errors of operations, with each text only once in the string table', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    const { diagnosticInfos, responseHeader } = await readUnknown(server, token, OPERATION_TEXT)
    const { stringTable } = responseHeader
    expect(stringTable).toHaveLength(2)
    expect(diagnosticInfos.map(info => resolveDiagnosticInfo(info, stringTable)?.localizedText)).toEqual([
      undefined,
      'The node does not exist in the address space of the server.',
      'The node does not exist in the address space of the server.',
    ])
    expect(diagnosticInfos[1].additionalInfo).toBeUndefined()

    const other = await readUnknown(server, token, OPERATION_INFO)
    expect(other.diagnosticInfos[1].additionalInfo).toContain('does not exist')
    expect(other.responseHeader.stringTable).toEqual([])
  })

  it('explains the error of a service', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    const { responseHeader } = await server.send<Response>(
      Object.assign(new CallRequest(), { methodsToCall: [] }), token, SERVICE_TEXT,
    )
    expect(responseHeader.serviceResult).toBe(StatusCode.BadNothingToDo)
    expect(resolveDiagnosticInfo(responseHeader.serviceDiagnostics, responseHeader.stringTable)?.localizedText)
      .toContain('nothing to do')
  })

  it('tells nothing about a rejected login', async () => {
    const server = makeServer()
    const { token } = await server.createSession('A')
    const { responseHeader } = await server.send<Response>(Object.assign(new ActivateSessionRequest(), {
      clientSignature: new SignatureData(),
      userIdentityToken: ExtensionObject.newBinary(
        Object.assign(new AnonymousIdentityToken(), { policyId: 'unknown policy' }),
      ),
      userTokenSignature: new SignatureData(),
    }), token, ALL_DIAGNOSTICS)
    expect(responseHeader.serviceResult & 0x8000_0000).not.toBe(0)
    expect(responseHeader.serviceDiagnostics.isEmpty()).toBe(true)
    expect(responseHeader.stringTable).toEqual([])
  })

  it('returns the clientMessage of a method, shortened to 256 bytes, but never the message of the error', async () => {
    const server = makeServer()
    const { token } = await server.connect('A')
    let error = new MethodError('internal', StatusCode.BadInvalidState, { clientMessage: 'ä'.repeat(200) })
    server.addressSpace.implementMethod(METHOD, {
      execute: () => {
        throw error
      },
    })
    server.addressSpace.addReference(ns0(ObjectIds.ObjectsFolder), ns0(ReferenceTypeIds.HasComponent), METHOD)
    const call = async (): Promise<ReturnType<typeof resolveDiagnosticInfo>> => {
      const { diagnosticInfos, responseHeader } = await server.send<CallResponse>(Object.assign(new CallRequest(), {
        methodsToCall: [Object.assign(new CallMethodRequest(), {
          objectId: ns0(ObjectIds.ObjectsFolder), methodId: METHOD, inputArguments: [],
        })],
      }), token, ALL_DIAGNOSTICS)
      return resolveDiagnosticInfo(diagnosticInfos[0], responseHeader.stringTable)
    }
    expect(await call()).toMatchObject({
      locale: 'en', localizedText: 'ä'.repeat(128), additionalInfo: 'ä'.repeat(200),
    })

    error = new MethodError('internal', StatusCode.BadInvalidState)
    expect(await call()).toBeUndefined()
  })
})
