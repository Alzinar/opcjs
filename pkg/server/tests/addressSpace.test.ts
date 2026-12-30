import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

import {
  BuiltInType,
  DataValue,
  type ExtensionObject,
  NodeId,
  SamplingIntervalDiagnosticsDataType,
  ServerStateEnum,
  type ServerStatusDataType,
  Variant,
  StatusCode,
  uaInt32,
  uaDouble,
} from 'opcjs-base'

// BuiltInType numeric constants (OPC UA Part 6 §5.1.2) — not yet exported from opcjs-base
const BUILTIN_STRING = 12
const BUILTIN_QUALIFIED_NAME = 20
const BUILTIN_LOCALIZED_TEXT = 21

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { ObjectIds, ReferenceTypeIds } from '../src/addressSpace/wellKnownIds.js'

// ── helpers ──────────────────────────────────────────────────────────────────

const stringTypeId = NodeId.newNumeric(0, 12)

// ── AddressSpace pre-populated nodes ─────────────────────────────────────────

describe('AddressSpace – pre-populated nodes', () => {
  it('Server node (i=2253) exists and has NodeClass attribute', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 2253)
    const dv = as.read(nodeId, AttributeId.NodeClass)
    expect(dv.statusCode).toBe(StatusCode.Good)
  })

  it('ServerArray node (i=2254) returns a string array value', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 2254)
    const dv = as.read(nodeId, AttributeId.Value)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.type).toBe(BUILTIN_STRING)
    expect(Array.isArray(dv.value?.value)).toBe(true)
    expect((dv.value?.value as string[]).length).toBeGreaterThan(0)
  })

  it('NamespaceArray node (i=2255) contains the OPC UA namespace URI', () => {
    const as = new AddressSpace()
    const dv = as.read(NodeId.newNumeric(0, 2255), AttributeId.Value)
    expect(dv.statusCode).toBe(StatusCode.Good)
    const ns = dv.value?.value as string[]
    expect(ns).toContain('http://opcfoundation.org/UA/')
  })

  it('ServerStatus node (i=2256) exists', () => {
    const as = new AddressSpace()
    const dv = as.read(NodeId.newNumeric(0, 2256), AttributeId.NodeId)
    expect(dv.statusCode).toBe(StatusCode.Good)
  })

  it('ServerStatus/CurrentTime node (i=2258) is a component of ServerStatus with the current time', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') })
    try {
      const as = new AddressSpace()
      const currentTimeId = NodeId.newNumeric(0, 2258)
      expect(as.read(currentTimeId, AttributeId.DataType).value?.value).toEqual(NodeId.newNumeric(0, 294)) // UtcTime

      vi.setSystemTime(new Date('2026-01-01T00:00:05Z'))

      expect(as.read(currentTimeId, AttributeId.Value).value?.value).toEqual(new Date('2026-01-01T00:00:05Z'))
      const components = as.getNode(NodeId.newNumeric(0, 2256))?.getReferences() ?? []
      expect(components.map(({ targetNodeId }) => targetNodeId.toString())).toContain(currentTimeId.toString())
    } finally {
      vi.useRealTimers()
    }
  })

  it('ServerStatus/State node (i=2259) follows setServerState', () => {
    const as = new AddressSpace()
    const stateId = NodeId.newNumeric(0, 2259)
    expect(as.read(stateId, AttributeId.Value).value?.value).toBe(0) // Running

    as.setServerState(ServerStateEnum.Shutdown)

    expect(as.read(stateId, AttributeId.Value).value?.value).toBe(4) // Shutdown
  })
})

describe('AddressSpace – Server/EstimatedReturnTime (i=12885)', () => {
  const estimatedReturnTimeId = NodeId.newNumeric(0, 12885)
  const noEstimate = new Date('1601-01-01T00:00:00Z')

  it('is a property of the Server object without an estimate', () => {
    const as = new AddressSpace()
    const reference = as.getNode(NodeId.newNumeric(0, 2253))?.getReferences()
      .find(({ targetNodeId }) => targetNodeId.toString() === estimatedReturnTimeId.toString())
    expect(reference?.referenceTypeId).toEqual(NodeId.newNumeric(0, 46)) // HasProperty
    expect(as.read(estimatedReturnTimeId, AttributeId.Value).value?.value).toEqual(noEstimate)
  })

  it('has the estimate until the server is running again', () => {
    const as = new AddressSpace()
    const returnTime = new Date('2030-01-01T00:00:00Z')
    as.setServerState(ServerStateEnum.Shutdown, returnTime)
    expect(as.read(estimatedReturnTimeId, AttributeId.Value).value?.value).toEqual(returnTime)

    as.setServerState(ServerStateEnum.Running)
    expect(as.read(estimatedReturnTimeId, AttributeId.Value).value?.value).toEqual(noEstimate)
  })
})

describe('AddressSpace – ServerStatus/SecondsTillShutdown (i=2992)', () => {
  const secondsTillShutdownId = NodeId.newNumeric(0, 2992)
  const serverStatusId = NodeId.newNumeric(0, 2256)
  const now = new Date('2026-01-01T00:00:00Z')
  let as: AddressSpace

  /** The value of the node, which must be the one in the structure of `ServerStatus`. */
  function readSeconds(): unknown {
    const seconds = as.read(secondsTillShutdownId, AttributeId.Value).value?.value
    const status = as.read(serverStatusId, AttributeId.Value).value?.value as ExtensionObject
    expect((status.data as ServerStatusDataType).secondsTillShutdown).toBe(seconds)
    return seconds
  }

  beforeEach(() => {
    vi.useFakeTimers({ now })
    as = new AddressSpace()
  })

  afterEach(() => vi.useRealTimers())

  it('is a UInt32 component of ServerStatus', () => {
    const reference = as.getNode(serverStatusId)?.getReferences()
      .find(({ targetNodeId }) => targetNodeId.toString() === secondsTillShutdownId.toString())
    expect(reference?.referenceTypeId).toEqual(NodeId.newNumeric(0, 47)) // HasComponent
    expect(as.read(secondsTillShutdownId, AttributeId.DataType).value?.value).toEqual(NodeId.newNumeric(0, 7))
    expect(as.read(secondsTillShutdownId, AttributeId.Value).value?.type).toBe(BuiltInType.UInt32)
  })

  it('counts down to the shutdown', () => {
    expect(readSeconds()).toBe(0)

    as.setServerState(ServerStateEnum.Shutdown, undefined, { time: new Date(now.getTime() + 10_000) })
    expect(readSeconds()).toBe(10)
    vi.advanceTimersByTime(3_500)
    expect(readSeconds()).toBe(7)
    vi.advanceTimersByTime(10_000)
    expect(readSeconds()).toBe(0)
  })

  it('is 0 if the time of the shutdown is not known, or if the server is running again', () => {
    const shutdownTime = new Date(now.getTime() + 10_000)
    as.setServerState(ServerStateEnum.Shutdown)
    expect(readSeconds()).toBe(0)

    as.setServerState(ServerStateEnum.Shutdown, undefined, { time: shutdownTime })
    as.setServerState(ServerStateEnum.Running, undefined, { time: shutdownTime })
    expect(readSeconds()).toBe(0)
  })
})

describe('AddressSpace – components of ServerStatus (i=2256)', () => {
  const numeric = (id: number): NodeId => NodeId.newNumeric(0, id)

  const description = {
    productUri: 'urn:product',
    manufacturerName: 'Manufacturer',
    productName: 'Product',
    softwareVersion: '1.2.3',
    buildNumber: '45',
    buildDate: new Date('2026-01-01T00:00:00Z'),
  }

  const readValue = (as: AddressSpace, id: number): unknown =>
    as.read(numeric(id), AttributeId.Value).value?.value

  const readStatus = (as: AddressSpace): ServerStatusDataType =>
    (readValue(as, 2256) as ExtensionObject).data as ServerStatusDataType

  it.each<[string, number, number, number, (status: ServerStatusDataType) => unknown]>([
    ['StartTime', 2256, 2257, 294, ({ startTime }) => startTime],
    ['State', 2256, 2259, 852, ({ state }) => state],
    ['ShutdownReason', 2256, 2993, 21, ({ shutdownReason }) => shutdownReason],
    ['ProductName', 2260, 2261, 12, ({ buildInfo }) => buildInfo.productName],
    ['ProductUri', 2260, 2262, 12, ({ buildInfo }) => buildInfo.productUri],
    ['ManufacturerName', 2260, 2263, 12, ({ buildInfo }) => buildInfo.manufacturerName],
    ['SoftwareVersion', 2260, 2264, 12, ({ buildInfo }) => buildInfo.softwareVersion],
    ['BuildNumber', 2260, 2265, 12, ({ buildInfo }) => buildInfo.buildNumber],
    ['BuildDate', 2260, 2266, 294, ({ buildInfo }) => buildInfo.buildDate],
  ])('%s has the value of the structure', (browseName, parentId, id, dataTypeId, getExpected) => {
    const as = new AddressSpace()
    as.setBuildInfo(description)

    expect(readValue(as, id)).toEqual(getExpected(readStatus(as)))
    expect(as.read(numeric(id), AttributeId.BrowseName).value?.value).toMatchObject({ name: browseName })
    expect(as.read(numeric(id), AttributeId.DataType).value?.value).toEqual(numeric(dataTypeId))
    const reference = as.getNode(numeric(parentId))?.getReferences()
      .find(({ targetNodeId }) => targetNodeId.toString() === numeric(id).toString())
    expect(reference?.referenceTypeId).toEqual(numeric(47)) // HasComponent
  })

  it('BuildInfo has the value of the structure', () => {
    const as = new AddressSpace()
    as.setBuildInfo(description)
    expect((readValue(as, 2260) as ExtensionObject).data).toEqual(readStatus(as).buildInfo)
    expect(readStatus(as).buildInfo).toMatchObject(description)
  })

  it('BuildInfo has no made-up values', () => {
    expect(readStatus(new AddressSpace()).buildInfo).toMatchObject({
      productUri: '',
      manufacturerName: '',
      productName: '',
      softwareVersion: '',
      buildNumber: '',
      buildDate: new Date('1601-01-01T00:00:00Z'),
    })
  })

  it('ShutdownReason has the reason until the server is running again', () => {
    const as = new AddressSpace()
    as.setServerState(ServerStateEnum.Shutdown, undefined, { reason: 'Maintenance' })
    expect(readValue(as, 2993)).toMatchObject({ text: 'Maintenance' })
    expect(readStatus(as).shutdownReason).toMatchObject({ text: 'Maintenance' })

    as.setServerState(ServerStateEnum.Running)
    expect(readValue(as, 2993)).toMatchObject({ text: '' })
  })
})

// ── addNamespace ──────────────────────────────────────────────────────────────

describe('AddressSpace – addNamespace', () => {
  it('assigns index 2 to the first registered namespace, after ns=0 and ns=1', () => {
    const as = new AddressSpace()
    const index = as.addNamespace('http://example.com/UA/Test/')
    expect(index).toBe(2)
  })

  it('appends the URI to NamespaceArray without discarding the existing entries', () => {
    const as = new AddressSpace()
    as.addNamespace('http://example.com/UA/Test/')
    const dv = as.read(NodeId.newNumeric(0, 2255), AttributeId.Value)
    expect(dv.value?.value).toEqual([
      'http://opcfoundation.org/UA/',
      'urn:opcjs-server:default-instance',
      'http://example.com/UA/Test/',
    ])
  })

  it('keeps the added namespaces if the ApplicationUri is set', () => {
    const as = new AddressSpace()
    as.addNamespace('http://example.com/UA/Test/')
    as.setApplicationUri('urn:my:server')
    const dv = as.read(NodeId.newNumeric(0, 2255), AttributeId.Value)
    expect(dv.value?.value).toEqual([
      'http://opcfoundation.org/UA/',
      'urn:my:server',
      'http://example.com/UA/Test/',
    ])
  })

  it('describes namespace 1 with the ApplicationUri in the namespace metadata', () => {
    const as = new AddressSpace()
    as.setApplicationUri('urn:my:server')
    const metadata = NodeId.newString(1, 'NamespaceMetadata')
    expect(as.getNode(metadata)?.browseName).toMatchObject({ namespaceIndex: 1, name: 'urn:my:server' })
    expect(as.read(metadata, AttributeId.BrowseName).value?.value).toMatchObject({ namespaceIndex: 1, name: 'urn:my:server' })
    expect(as.getNode(metadata)?.displayName.text).toBe('urn:my:server')
    expect(as.read(metadata, AttributeId.DisplayName).value?.value).toMatchObject({ text: 'urn:my:server' })
    expect(as.read(NodeId.newString(1, 'NamespaceMetadata.NamespaceUri'), AttributeId.Value).value?.value).toBe('urn:my:server')
  })

  it('assigns increasing indexes across multiple calls', () => {
    const as = new AddressSpace()
    const first = as.addNamespace('http://example.com/UA/First/')
    const second = as.addNamespace('http://example.com/UA/Second/')
    expect(first).toBe(2)
    expect(second).toBe(3)
  })

  it('updates NamespaceArray ArrayDimensions to match the new length', () => {
    const as = new AddressSpace()
    as.addNamespace('http://example.com/UA/Test/')
    const dv = as.read(NodeId.newNumeric(0, 2255), AttributeId.ArrayDimensions)
    expect(dv.value?.value).toEqual([3])
  })
})


// ── read – error codes ────────────────────────────────────────────────────────

describe('AddressSpace – read error codes', () => {
  it('returns BadNodeIdUnknown for an absent node', () => {
    const as = new AddressSpace()
    const dv = as.read(NodeId.newNumeric(0, 9999), AttributeId.Value)
    expect(dv.statusCode).toBe(StatusCode.BadNodeIdUnknown)
  })

  it('returns BadAttributeIdInvalid when attribute is missing on the node', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 99)
    as.addObject(nodeId, 'TestObj')
    // Attribute 13 (Value) does not exist on an Object node
    const dv = as.read(nodeId, AttributeId.Value)
    expect(dv.statusCode).toBe(StatusCode.BadAttributeIdInvalid)
  })
})

// ── addObject ─────────────────────────────────────────────────────────────────

describe('AddressSpace – addObject', () => {
  it('creates a readable Object node with BrowseName', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 100)
    as.addObject(nodeId, 'MyObject')
    const dv = as.read(nodeId, AttributeId.BrowseName)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.type).toBe(BUILTIN_QUALIFIED_NAME)
  })

  it('uses displayName argument when provided', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 101)
    as.addObject(nodeId, 'Obj', 'My Object Label')
    const dv = as.read(nodeId, AttributeId.DisplayName)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.type).toBe(BUILTIN_LOCALIZED_TEXT)
  })
})

// ── addVariable ──────────────────────────────────────────────────────────────

describe('AddressSpace – addVariable', () => {
  it('creates a readable Variable node with the supplied value', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 200)
    as.addVariable(nodeId, 'Temperature', stringTypeId, Variant.newFrom('hot'))
    const dv = as.read(nodeId, AttributeId.Value)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.value).toBe('hot')
  })

  it('AccessLevel defaults to 1 (CurrentRead)', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 201)
    as.addVariable(nodeId, 'Sensor', stringTypeId, Variant.newFrom(true))
    const dv = as.read(nodeId, AttributeId.AccessLevel)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.value).toBe(1)
  })

  it('ValueRank defaults to -1 (scalar)', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 202)
    as.addVariable(nodeId, 'Counter', stringTypeId, Variant.newFrom(uaInt32(0)))
    const dv = as.read(nodeId, AttributeId.ValueRank)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.value).toBe(-1)
  })

  it('can update value via setValue', () => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, 203)
    const node = as.addVariable(nodeId, 'Speed', stringTypeId, Variant.newFrom(uaDouble(0)))
    node.setValue(Variant.newFrom(uaDouble(99.9)))
    const dv = as.read(nodeId, AttributeId.Value)
    expect(dv.value?.value).toBe(99.9)
  })
})

// ── Standard nodes ────────────────────────────────────────────────────────────

describe('AddressSpace – standard nodes', () => {
  // From https://github.com/OPCFoundation/UA-Nodeset/blob/latest/Schema/NodeIds.csv
  it.each([
    [2253, 'EstimatedReturnTime', 12885],
    [2253, 'LocalTime', 17634],
    [2253, 'Namespaces', 11715],
    [11715, 'http://opcfoundation.org/UA/', 15957],
    [15957, 'NamespaceUri', 15958],
    [15957, 'NamespaceVersion', 15959],
    [15957, 'NamespacePublicationDate', 15960],
    [15957, 'IsNamespaceSubset', 15961],
    [15957, 'StaticNodeIdTypes', 15962],
    [15957, 'StaticNumericNodeIdRange', 15963],
    [15957, 'StaticStringNodeIdPattern', 15964],
    [2253, 'ServerDiagnostics', 2274],
    [2274, 'SamplingIntervalDiagnosticsArray', 2289],
    [2274, 'EnabledFlag', 2294],
    [2274, 'ServerDiagnosticsSummary', 2275],
    [2275, 'ServerViewCount', 2276],
    [2275, 'CurrentSessionCount', 2277],
    [2275, 'CumulatedSessionCount', 2278],
    [2275, 'SecurityRejectedSessionCount', 2279],
    [2275, 'SessionTimeoutCount', 2281],
    [2275, 'SessionAbortCount', 2282],
    [2275, 'PublishingIntervalCount', 2284],
    [2275, 'CurrentSubscriptionCount', 2285],
    [2275, 'CumulatedSubscriptionCount', 2286],
    [2275, 'SecurityRejectedRequestsCount', 2287],
    [2275, 'RejectedRequestsCount', 2288],
    [2275, 'RejectedSessionCount', 3705],
    [2274, 'SubscriptionDiagnosticsArray', 2290],
    [2274, 'SessionsDiagnosticsSummary', 3706],
    [3706, 'SessionDiagnosticsArray', 3707],
    [3706, 'SessionSecurityDiagnosticsArray', 3708],
    [58, 'SessionsDiagnosticsSummaryType', 2026],
    [58, 'SessionDiagnosticsObjectType', 2029],
    [63, 'ServerDiagnosticsSummaryType', 2150],
    [63, 'SamplingIntervalDiagnosticsArrayType', 2164],
    [63, 'SubscriptionDiagnosticsArrayType', 2171],
    [63, 'SubscriptionDiagnosticsType', 2172],
    [63, 'SessionDiagnosticsArrayType', 2196],
    [63, 'SessionDiagnosticsVariableType', 2197],
    [63, 'SessionSecurityDiagnosticsArrayType', 2243],
    [63, 'SessionSecurityDiagnosticsType', 2244],
    [2268, 'ModellingRules', 2996],
    [2268, 'AggregateFunctions', 2997],
    [2268, 'MaxSessions', 24095],
    [2268, 'MaxSubscriptions', 24096],
    [2268, 'MaxMonitoredItems', 24097],
    [2268, 'MaxSubscriptionsPerSession', 24098],
    [2268, 'MaxMonitoredItemsPerSubscription', 24104],
    [2268, 'MaxMonitoredItemsQueueSize', 31916],
    [11704, 'MaxNodesPerRead', 11705],
    [11704, 'MaxNodesPerWrite', 11707],
    [11704, 'MaxNodesPerMethodCall', 11709],
    [11704, 'MaxNodesPerBrowse', 11710],
    [11704, 'MaxNodesPerRegisterNodes', 11711],
    [11704, 'MaxNodesPerTranslateBrowsePathsToNodeIds', 11712],
    [11704, 'MaxMonitoredItemsPerCall', 11714],
    [85, 'Locations', 31915],
    [62, 'OptionSetType', 11487],
    [62, 'SelectionListType', 16309],
    [47, 'HasAddIn', 17604],
  ])('i=%i has the child %s with i=%i', (parentId, name, id) => {
    const as = new AddressSpace()
    const nodeId = NodeId.newNumeric(0, id)
    expect(as.getNode(nodeId)?.browseName).toMatchObject({ namespaceIndex: 0, name })
    const parents = as.getNode(nodeId)?.getReferences().filter(({ isForward }) => !isForward)
    expect(parents?.map(({ targetNodeId }) => targetNodeId.toString())).toContain(NodeId.newNumeric(0, parentId).toString())
  })

  it('leaves namespace 1 to the application, except for the namespace metadata', () => {
    const as = new AddressSpace()
    const found = new Set<string>()
    const visit = (nodeId: NodeId): void => {
      const key = nodeId.toString()
      if (found.has(key)) return
      found.add(key)
      as.getNode(nodeId)?.getReferences().forEach(({ targetNodeId }) => visit(targetNodeId))
    }
    visit(NodeId.newNumeric(0, ObjectIds.RootFolder))
    expect(found.size).toBeGreaterThan(100)
    const own = [...found].filter(key => key.startsWith('ns=1;'))
    expect(own).toHaveLength(8)
    expect(own.filter(key => !key.startsWith('ns=1;s=NamespaceMetadata'))).toEqual([])
  })

  it('does not tell limits that the server does not have', () => {
    const as = new AddressSpace()
    for (const id of [ObjectIds.ServerCapabilities_MaxArrayLength, ObjectIds.ServerCapabilities_MaxStringLength, ObjectIds.ServerCapabilities_MaxByteStringLength]) {
      expect(as.getNode(NodeId.newNumeric(0, id))).toBeUndefined()
    }
  })

  it.each([
    ['namespace 0', NodeId.newNumeric(0, ObjectIds.OPCUANamespaceMetadata), {
      NamespaceUri: 'http://opcfoundation.org/UA/',
      NamespaceVersion: '1.05.07',
      NamespacePublicationDate: new Date('2026-07-30T00:00:00Z'),
      IsNamespaceSubset: true,
      StaticNodeIdTypes: [0],
      StaticNumericNodeIdRange: [],
      StaticStringNodeIdPattern: undefined,
    }],
    ['namespace 1', NodeId.newString(1, 'NamespaceMetadata'), {
      NamespaceUri: 'urn:opcjs-server:default-instance',
      NamespaceVersion: undefined,
      NamespacePublicationDate: new Date('1601-01-01T00:00:00Z'),
      IsNamespaceSubset: false,
      StaticNodeIdTypes: [],
      StaticNumericNodeIdRange: [],
      StaticStringNodeIdPattern: undefined,
    }],
  ])('describes %s with all mandatory properties', (_name, metadataId, expected) => {
    const as = new AddressSpace()
    const properties = as.getNode(metadataId)?.getReferences()
      .filter(({ isForward, referenceTypeId }) => isForward && referenceTypeId.identifier === ReferenceTypeIds.HasProperty)
      .map(({ targetNodeId }) => as.getNode(targetNodeId))
    expect(properties?.every(property => property?.browseName.namespaceIndex === 0)).toBe(true)
    expect(Object.fromEntries(properties?.map(property =>
      [property?.browseName.name, property?.read(AttributeId.Value).value?.value]) ?? [])).toEqual(expected)
  })
})

// ── Embedded DataChange Subscription 2022 Server Facet ───────────────────────

describe('AddressSpace – Base Info Server Capabilities Subscriptions', () => {
  it('exposes MaxSubscriptions, MaxMonitoredItems, MaxSubscriptionsPerSession, MaxMonitoredItemsPerSubscription and MaxMonitoredItemsQueueSize', () => {
    const as = new AddressSpace()
    for (const id of [
      ObjectIds.ServerCapabilities_MaxSubscriptions,
      ObjectIds.ServerCapabilities_MaxMonitoredItems,
      ObjectIds.ServerCapabilities_MaxSubscriptionsPerSession,
      ObjectIds.ServerCapabilities_MaxMonitoredItemsPerSubscription,
      ObjectIds.ServerCapabilities_MaxMonitoredItemsQueueSize,
    ]) {
      const dv = as.read(NodeId.newNumeric(0, id), AttributeId.Value)
      expect(dv.statusCode).toBe(StatusCode.Good)
      expect(dv.value?.value).toBeGreaterThan(0)
    }
  })

  it('exposes MaxMonitoredItemsPerCall under OperationLimits', () => {
    const as = new AddressSpace()
    const dv = as.read(NodeId.newNumeric(0, ObjectIds.OperationLimits_MaxMonitoredItemsPerCall), AttributeId.Value)
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.value).toBeGreaterThan(0)
  })

  it('exposes an AggregateFunctions folder', () => {
    const as = new AddressSpace()
    const dv = as.read(NodeId.newNumeric(0, ObjectIds.ServerCapabilities_AggregateFunctions), AttributeId.NodeClass)
    expect(dv.statusCode).toBe(StatusCode.Good)
  })
})

describe('AddressSpace – Base Info Fixed SamplingInterval', () => {
  it('SamplingIntervalDiagnosticsArray reads as empty until wired', () => {
    const as = new AddressSpace()
    const dv = as.read(
      NodeId.newNumeric(0, ObjectIds.ServerDiagnostics_SamplingIntervalDiagnosticsArray),
      AttributeId.Value,
    )
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(dv.value?.value).toEqual([])
  })

  it('reads as empty while EnabledFlag is false, even once wired to live data', () => {
    const as = new AddressSpace()
    const diag = new SamplingIntervalDiagnosticsDataType()
    diag.samplingInterval = 100
    diag.monitoredItemCount = 2
    diag.maxMonitoredItemCount = 2
    diag.disabledMonitoredItemCount = 0
    as.wireSubscriptionDiagnostics(() => [diag])

    const dv = as.read(
      NodeId.newNumeric(0, ObjectIds.ServerDiagnostics_SamplingIntervalDiagnosticsArray),
      AttributeId.Value,
    )
    expect(dv.value?.value).toEqual([])
  })

  it('reports live diagnostics once EnabledFlag is set to true', () => {
    const as = new AddressSpace()
    const diag = new SamplingIntervalDiagnosticsDataType()
    diag.samplingInterval = 100
    diag.monitoredItemCount = 2
    diag.maxMonitoredItemCount = 2
    diag.disabledMonitoredItemCount = 0
    as.wireSubscriptionDiagnostics(() => [diag])

    as.write(
      NodeId.newNumeric(0, ObjectIds.ServerDiagnostics_EnabledFlag),
      AttributeId.Value,
      new DataValue(Variant.newFrom(true), StatusCode.Good),
    )

    const dv = as.read(
      NodeId.newNumeric(0, ObjectIds.ServerDiagnostics_SamplingIntervalDiagnosticsArray),
      AttributeId.Value,
    )
    expect(dv.statusCode).toBe(StatusCode.Good)
    expect(Array.isArray(dv.value?.value)).toBe(true)
    expect((dv.value?.value as unknown[]).length).toBe(1)
  })
})
