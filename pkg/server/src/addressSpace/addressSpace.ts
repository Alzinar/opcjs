import {
  type NodeId,
  DataValue,
  StatusCode,
  Variant,
  QualifiedName,
  LocalizedText,
  NodeId as NodeIdClass,
  NodeIdType,
  ExtensionObject,
  SamplingIntervalDiagnosticsDataType,
  ServerStatusDataType,
  BuildInfo,
  ServerStateEnum,
  TimeZoneDataType,
  Argument,
  uaByte,
  uaDouble,
  uaUint16,
  uaUint32,
  uaInt32,
  PermissionFlags,
  type RolePermission,
  WellKnownRoles,
} from 'opcjs-base'
import { DEFAULT_SERVER_LIMITS, type ServerLimits } from '../configuration/serverLimits.js'
import type { ConditionRefresh } from '../events/eventDispatcher.js'
import type { MethodArgument, MethodImplementation } from '../methods/methodImplementation.js'
import { findBuiltInTypes, type ValueType } from './dataTypes.js'
import type { IAddressSpace, NamespaceAccess } from './iAddressSpace.js'
import { addRoleObject, addRoleSet, forSecurityAdmin } from './roleSet.js'
import type { ServerDiagnostics } from '../diagnostics/serverDiagnostics.js'
import { getUserRolePermissions } from '../security/accessControl.js'
import { DiagnosticsNodes } from './diagnosticsNodes.js'
import { addStandardEventTypes } from './standardEventTypes.js'
import {
  ObjectNode,
  VariableNode,
  ObjectTypeNode,
  VariableTypeNode,
  ReferenceTypeNode,
  DataTypeNode,
  MethodNode,
  ViewNode,
  OpcUaNode,
  AccessLevelFlags,
  AttributeId,
  EventNotifierFlags,
  makeRolePermissionsVariant,
} from './node.js'
import { ObjectIds, ObjectTypeIds, ReferenceTypeIds, VariableTypeIds, DataTypeIds, MethodIds } from './wellKnownIds.js'
import { MAX_MONITORED_ITEMS_QUEUE_SIZE, MIN_SAMPLING_INTERVAL_MS } from '../subscription/monitoredItem.js'

/** What is known about the software of the server (OPC UA Part 5 §12.4). */
export type BuildDescription = {
  readonly productUri?: string
  readonly manufacturerName?: string
  readonly productName?: string
  readonly softwareVersion?: string
  readonly buildNumber?: string
  readonly buildDate?: Date
}

// Authoritative server identity strings used in standard address-space nodes.
const MAX_UINT32 = 0xffff_ffff
/** OPC UA `MinDateTime`, which stands for a time that is not known. */
const MIN_DATE_TIME = new Date(-11_644_473_600_000)
/** ApplicationUri of the server until {@link AddressSpace.setApplicationUri} is called. */
const DEFAULT_APPLICATION_URI = 'urn:opcjs-server:default-instance'
const OPCUA_NAMESPACE_URI = 'http://opcfoundation.org/UA/'
/** Version of the NodeSet from which the NodeIds in `wellKnownIds.ts` are. */
const OPCUA_NAMESPACE_VERSION = '1.05.07'
const OPCUA_NAMESPACE_PUBLICATION_DATE = new Date('2026-07-30T00:00:00Z')
const CORE_2022_SERVER_FACET_URI = 'http://opcfoundation.org/UA-Profile/Server/Core2022Facet'

const stringTypeId = NodeIdClass.newNumeric(0, DataTypeIds.String)
const uint32TypeId = NodeIdClass.newNumeric(0, DataTypeIds.UInt32)
const doubleTypeId = NodeIdClass.newNumeric(0, DataTypeIds.Double)

// `Variant.newFrom` cannot infer an element BuiltInType from an empty array;
// reuse the type tag from a throwaway single-element ExtensionObject array
// instead (see `samplingIntervalDiagnosticsVariant` below).
const EXTENSION_OBJECT_ARRAY_TYPE = Variant.newFrom([ExtensionObject.newEmpty()]).type

/** Builds the `SamplingIntervalDiagnosticsArray` Value Variant, valid even when `items` is empty. */
function samplingIntervalDiagnosticsVariant(items: SamplingIntervalDiagnosticsDataType[]): Variant {
  if (items.length === 0) return new Variant(EXTENSION_OBJECT_ARRAY_TYPE, [])
  return Variant.newFrom(items.map(d => ExtensionObject.newBinary(d)))
}

type LimitName = keyof ServerLimits | 'maxSessions'

const DEFAULT_LIMITS: Readonly<Record<LimitName, number>> = { ...DEFAULT_SERVER_LIMITS, maxSessions: 100 }

function makeLimit(name: LimitName, value: number): Variant {
  return Variant.newFrom(name === 'maxBrowseContinuationPoints' ? uaUint16(value) : uaUint32(value))
}

const STRING_TYPE = Variant.newFrom('').type
const INT32_TYPE = Variant.newFrom(uaInt32(0)).type

/** Mandatory Properties of NamespaceMetadataType (OPC UA Part 5 §6.3.13). */
type NamespaceProperty =
  | 'NamespaceUri'
  | 'NamespaceVersion'
  | 'NamespacePublicationDate'
  | 'IsNamespaceSubset'
  | 'StaticNodeIdTypes'
  | 'StaticNumericNodeIdRange'
  | 'StaticStringNodeIdPattern'

/** Optional Properties of NamespaceMetadataType about the access to the nodes. */
type NamespaceAccessProperty = 'DefaultRolePermissions' | 'DefaultUserRolePermissions' | 'DefaultAccessRestrictions'

/**
 * Rules of a namespace until the application sets others: everyone may do what the server supports, as
 * without any rules, but only administrators can read the rules (OPC UA Part 3 §5.2.9).
 */
const OPEN_ACCESS: NamespaceAccess = {
  rolePermissions: [
    {
      roleId: WellKnownRoles.Anonymous,
      permissions:
        PermissionFlags.Browse | PermissionFlags.Read | PermissionFlags.Write | PermissionFlags.Call |
        PermissionFlags.ReceiveEvents,
    },
    ...forSecurityAdmin(PermissionFlags.ReadRolePermissions),
  ],
  accessRestrictions: 0,
}

type NamespaceDescription = {
  readonly nodeId: NodeId
  readonly uri: string
  readonly version: string | undefined
  readonly publicationDate: Date
  /** Whether the server has only a part of the nodes of the namespace. */
  readonly isSubset: boolean
  /** Types of NodeIds whose nodes are identical in all servers. */
  readonly staticNodeIdTypes: readonly NodeIdType[]
  readonly getPropertyId: (name: NamespaceProperty) => NodeId
}

const booleanTypeId = NodeIdClass.newNumeric(0, DataTypeIds.Boolean)
const nodeIdTypeId = NodeIdClass.newNumeric(0, DataTypeIds.NodeId)

/**
 * In-memory address space implementing the Address Space Base, Base Info
 * Core Structure 2, and Base Info Server Capabilities 2 conformance units.
 *
 * Nodes are stored in a `Map<string, OpcUaNode>` keyed by `NodeId.toString()`.
 * The standard entry points (`Root`, `Objects`, `Types`), the built-in
 * ReferenceType hierarchy, a handful of representative ObjectType /
 * VariableType / DataType nodes, and the `Server` object (with
 * `ServerCapabilities` and `OperationLimits`) are pre-populated at
 * construction time.
 */
export class AddressSpace implements IAddressSpace {
  private readonly nodes = new Map<string, OpcUaNode>()
  /** `Server/ServerDiagnostics/EnabledFlag` \u2014 gates {@link samplingIntervalDiagnosticsArray}. */
  private serverDiagnosticsEnabledFlag!: VariableNode
  private diagnosticsNodes!: DiagnosticsNodes
  /** `Server/ServerDiagnostics/SamplingIntervalDiagnosticsArray` \u2014 wired to live data by {@link wireSubscriptionDiagnostics}. */
  private samplingIntervalDiagnosticsArray!: VariableNode
  /** Variables of `Server/ServerCapabilities` that tell a limit, wired to the configuration by {@link wireLimits}. */
  private readonly limitNodes = new Map<LimitName, VariableNode>()
  private conditionRefresh?: ConditionRefresh
  /** `Server/NamespaceArray` (ns=0;i=2255) \u2014 appended to by {@link addNamespace}. */
  private namespaceArray!: VariableNode
  /** `Server/ServerArray`, written to by {@link setApplicationUri}. */
  private serverArray!: VariableNode
  /** Metadata of namespace 1 in `Server/Namespaces`, written to by {@link setApplicationUri}. */
  private serverNamespace!: { readonly metadata: ObjectNode; readonly uri: VariableNode }
  /** `Server/ServerStatus/State` \u2014 mutated by {@link setServerState} to simulate a shutdown announcement. */
  private serverState: ServerStateEnum = ServerStateEnum.Running
  /** Value of `Server/ServerStatus/BuildInfo`. */
  private buildInfo = createBuildInfo({})
  /** Set the nodes of `BuildInfo` and its fields to the value. */
  private readonly buildInfoSetters: ((buildInfo: BuildInfo) => void)[] = []
  /** What is known about a planned shutdown. Set by {@link setServerState}. */
  private shutdown: { readonly time?: Date; readonly reason?: string } = {}
  /** Rules of the namespaces with access control, by namespace index. Empty until the application sets rules. */
  private readonly namespaceAccess = new Map<number, NamespaceAccess>()
  /** `Server/EstimatedReturnTime`, written to by {@link setServerState}. */
  private estimatedReturnTime!: VariableNode

  constructor() {
    this.populateReferenceTypes()
    this.populateTypeSystem()
    this.populateCoreStructure()
    this.populateServerObject()
    this.populateOptionalExtras()
  }

  /**
   * Wires `Server/ServerDiagnostics/SamplingIntervalDiagnosticsArray` to live
   * data from the server's `SubscriptionManager` (Base Info Fixed
   * SamplingInterval CU). While `EnabledFlag` is `false` the array reads as
   * empty, per Part 5 §6.3.13. Called from `OpcUaServer.start()`.
   */
  wireSubscriptionDiagnostics(getDiagnostics: () => SamplingIntervalDiagnosticsDataType[]): void {
    this.samplingIntervalDiagnosticsArray.setValueProvider(() => {
      const enabled = this.serverDiagnosticsEnabledFlag.read(AttributeId.Value).value?.value === true
      return samplingIntervalDiagnosticsVariant(enabled ? getDiagnostics() : [])
    })
  }

  /**
   * Publishes the diagnostics of the running server in `Server/ServerDiagnostics`. Clients can enable and
   * disable them with `EnabledFlag`. Called from `OpcUaServer.start()`.
   *
   * @param isEnabled - Whether to start with it, whatever `EnabledFlag` is at the moment
   * @returns Function that removes the diagnostics again, for the end of the server
   */
  wireDiagnostics(diagnostics: ServerDiagnostics, isEnabled: boolean): () => void {
    const flag = this.serverDiagnosticsEnabledFlag
    const apply = (value: Variant | undefined): void => {
      diagnostics.setEnabled(value?.value === true)
      this.diagnosticsNodes.setDynamicNodes(diagnostics.isEnabled)
    }
    this.diagnosticsNodes.setSource(diagnostics)
    diagnostics.observer = this.diagnosticsNodes
    flag.onValueWritten = ({ value }) => apply(value)
    if (isEnabled) {
      flag.setValue(Variant.newFrom(true))
    }
    apply(flag.read(AttributeId.Value).value)
    return () => {
      flag.onValueWritten = undefined
      diagnostics.observer = undefined
      this.diagnosticsNodes.setSource(undefined)
    }
  }

  /** Number of View nodes. */
  getViewCount(): number {
    return [...this.nodes.values()].filter(node => node instanceof ViewNode).length
  }

  /** Makes `Server/ServerCapabilities` tell the limits of the running server. Called from `OpcUaServer.start()`. */
  wireLimits(getLimits: () => Readonly<Record<LimitName, number>>): void {
    for (const [name, node] of this.limitNodes) {
      node.setValueProvider(() => makeLimit(name, getLimits()[name]))
    }
  }

  /**
   * Connects the Methods `ConditionRefresh` and `ConditionRefresh2` of ConditionType to the running
   * server. Called from `OpcUaServer.start()`.
   */
  wireConditionRefresh(refresh: ConditionRefresh): void {
    const isWired = this.conditionRefresh !== undefined
    this.conditionRefresh = refresh
    if (isWired) {
      return
    }
    const integerId = NodeIdClass.newNumeric(0, DataTypeIds.IntegerId)
    const subscriptionId = { name: 'SubscriptionId', dataType: integerId }
    const monitoredItemId = { name: 'MonitoredItemId', dataType: integerId }
    this.implementMethod(
      NodeIdClass.newNumeric(0, MethodIds.ConditionType_ConditionRefresh),
      {
        inputArguments: [subscriptionId],
        execute: ([subscription], { session }) => this.conditionRefresh?.(session, Number(subscription.value)),
      },
      { inputArguments: NodeIdClass.newNumeric(0, MethodIds.ConditionType_ConditionRefresh_InputArguments) },
    )
    this.implementMethod(
      NodeIdClass.newNumeric(0, MethodIds.ConditionType_ConditionRefresh2),
      {
        inputArguments: [subscriptionId, monitoredItemId],
        execute: ([subscription, item], { session }) =>
          this.conditionRefresh?.(session, Number(subscription.value), Number(item.value)),
      },
      { inputArguments: NodeIdClass.newNumeric(0, MethodIds.ConditionType_ConditionRefresh2_InputArguments) },
    )
  }

  /**
   * Registers `uri` as an additional namespace, appending it to
   * `Server/NamespaceArray` (ns=0;i=2255) and returning its assigned
   * namespace index. ns=0 (`http://opcfoundation.org/UA/`) and ns=1 (the
   * ApplicationUri of this server, see {@link setApplicationUri}) are
   * pre-registered, so the first call returns `2`.
   *
   * @see OPC UA Part 3 \u00a76.3.4 (NamespaceArray); Part 5 \u00a78.2.2.
   */
  addNamespace(uri: string): number {
    const uris = this.getNamespaceUris()
    const index = uris.length
    uris.push(uri)
    this.namespaceArray.setValue(Variant.newFrom(uris))
    return index
  }

  /**
   * Sets `Server/ServerStatus/State` (and, optionally, `Server/EstimatedReturnTime`), letting tests
   * simulate a server shutdown announcement (Session Client Detect Shutdown conformance unit).
   * Clients observe the change on their next keep-alive read of `Server_ServerStatus`
   * (ns=0;i=2256) or, once supported, a `StatusChangeNotification`.
   *
   * @param estimatedReturnTime - When the server expects to be running again. Without it, the
   *   property stays as it is, unless the server is running: then there is none (Part 5 §9.4).
   * @param shutdown - Only relevant for the state `Shutdown`. The server does not shut down on its own.
   * @param shutdown.time - When the server will shut down, for `ServerStatus/SecondsTillShutdown`.
   * @param shutdown.reason - Text for `ServerStatus/ShutdownReason`.
   *
   * @see OPC UA Part 5 \u00a712.6
   */
  setServerState(
    state: ServerStateEnum,
    estimatedReturnTime?: Date,
    shutdown: { time?: Date; reason?: string } = {},
  ): void {
    this.serverState = state
    this.shutdown = state === ServerStateEnum.Shutdown ? shutdown : {}
    const returnTime = state === ServerStateEnum.Running ? MIN_DATE_TIME : estimatedReturnTime
    if (returnTime !== undefined) {
      this.estimatedReturnTime.setValue(Variant.newFrom(returnTime))
    }
  }

  /**
   * Sets the ApplicationUri of the server, which is the first entry of `Server/ServerArray` and the URI
   * of namespace 1 (OPC UA Part 5 §6.3.1). `OpcUaServer.start()` calls it with its configuration.
   */
  setApplicationUri(applicationUri: string): void {
    this.serverArray.setValue(Variant.newFrom([applicationUri]))
    const uris = this.getNamespaceUris()
    uris[1] = applicationUri
    this.namespaceArray.setValue(Variant.newFrom(uris))
    this.serverNamespace.metadata.rename(new QualifiedName(1, applicationUri))
    this.serverNamespace.uri.setValue(Variant.newFrom(applicationUri))
  }

  /**
   * Defines what the Roles may do with a node, instead of the rules of its namespace. A Session has the
   * permissions of all its Roles together. Every Session has the Role `WellKnownRoles.Anonymous`.
   *
   * As soon as there is any rule, clients can see the Roles in `Server/ServerCapabilities/RoleSet`. Until
   * then, everyone may do everything.
   *
   * @param rolePermissions - An empty array reverts to the rules of the namespace. To deny everyone the
   *   access, give a Role no permissions.
   * @throws If the node or its namespace is unknown
   * @see OPC UA Part 3 §5.2.9
   */
  setRolePermissions(nodeId: NodeId, rolePermissions: readonly RolePermission[]): void {
    const node = this.getExistingNode(nodeId)
    this.enableAccessControl(nodeId.namespace)
    node.setRolePermissions(rolePermissions)
  }

  /**
   * Defines what the channel of a client needs for the access to a node, instead of the restrictions of
   * its namespace.
   *
   * @param accessRestrictions - `AccessRestrictionFlags`; 0 for none
   * @throws If the node or its namespace is unknown
   * @see OPC UA Part 3 §5.2.11
   */
  setAccessRestrictions(nodeId: NodeId, accessRestrictions: number): void {
    const node = this.getExistingNode(nodeId)
    this.enableAccessControl(nodeId.namespace)
    node.setAccessRestrictions(accessRestrictions)
  }

  /**
   * Defines what the Roles may do with those nodes of a namespace that have no own permissions, see
   * {@link setRolePermissions}. By default, everyone may do everything.
   *
   * @throws If the namespace is unknown
   */
  setDefaultRolePermissions(namespaceIndex: number, rolePermissions: readonly RolePermission[]): void {
    const { accessRestrictions } = this.enableAccessControl(namespaceIndex)
    this.namespaceAccess.set(namespaceIndex, { rolePermissions: [...rolePermissions], accessRestrictions })
  }

  /**
   * Defines what the channel of a client needs for the access to those nodes of a namespace that have no
   * own restrictions, see {@link setAccessRestrictions}. By default, there are none.
   *
   * @throws If the namespace is unknown
   */
  setDefaultAccessRestrictions(namespaceIndex: number, accessRestrictions: number): void {
    const { rolePermissions } = this.enableAccessControl(namespaceIndex)
    this.namespaceAccess.set(namespaceIndex, { rolePermissions, accessRestrictions })
  }

  /**
   * Adds a Role of the application to `Server/ServerCapabilities/RoleSet`, so that clients can find its
   * name. The option `assignRoles` of the server decides who has it.
   */
  addRole(roleId: NodeId, name: string): void {
    this.enableAccessControl(roleId.namespace)
    addRoleObject(this, {
      roleId,
      name,
      propertyIds: {
        identities: makeChildId(roleId, 'Identities'),
        customConfiguration: makeChildId(roleId, 'CustomConfiguration'),
      },
    })
  }

  /** Returns the rules for those nodes of a namespace that have none; undefined if everything is allowed. */
  getNamespaceAccess(namespaceIndex: number): NamespaceAccess | undefined {
    return this.namespaceAccess.get(namespaceIndex)
  }

  private getExistingNode(nodeId: NodeId): OpcUaNode {
    const node = this.getNode(nodeId)
    if (node === undefined) {
      throw new Error(`Unknown node ${nodeId.toString()}`)
    }
    return node
  }

  /** Publishes the rules of a namespace, unless it has been done before, and returns them. */
  private enableAccessControl(namespaceIndex: number): NamespaceAccess {
    const existing = this.namespaceAccess.get(namespaceIndex)
    if (existing !== undefined) {
      return existing
    }
    const uri = this.getNamespaceUris().at(namespaceIndex)
    if (uri === undefined) {
      throw new Error(`Unknown namespace ${namespaceIndex}. Add it with addNamespace() first.`)
    }
    const isFirst = this.namespaceAccess.size === 0
    // Has to be set first, because the nodes that are added here have rules as well.
    this.namespaceAccess.set(namespaceIndex, OPEN_ACCESS)
    if (isFirst) {
      addRoleSet(this)
    }
    this.addNamespaceAccessProperties(namespaceIndex, uri)
    return OPEN_ACCESS
  }

  private addNamespaceAccessProperties(namespaceIndex: number, uri: string): void {
    const metadataId = this.findNamespaceMetadata(namespaceIndex, uri)
    const add = (name: NamespaceAccessProperty, dataTypeId: number, valueRank: number): VariableNode => {
      const nodeId =
        namespaceIndex === 0
          ? NodeIdClass.newNumeric(0, ObjectIds[`OPCUANamespaceMetadata_${name}`])
          : makeChildId(metadataId, name)
      return this.addMetadataProperty(metadataId, nodeId, name, dataTypeId, Variant.newNull(), valueRank)
    }
    const getAccess = (): NamespaceAccess => this.namespaceAccess.get(namespaceIndex) ?? OPEN_ACCESS

    const rolePermissions = add('DefaultRolePermissions', DataTypeIds.RolePermissionType, 1)
    rolePermissions.setValueProvider(() => makeRolePermissionsVariant(getAccess().rolePermissions))
    this.setRolePermissions(rolePermissions.nodeId, forSecurityAdmin(PermissionFlags.Browse | PermissionFlags.Read))

    add('DefaultUserRolePermissions', DataTypeIds.RolePermissionType, 1).setRoleValueProvider(roles =>
      makeRolePermissionsVariant(getUserRolePermissions(getAccess().rolePermissions, roles)))
    add('DefaultAccessRestrictions', DataTypeIds.AccessRestrictionType, -1)
      .setValueProvider(() => Variant.newFrom(uaUint16(getAccess().accessRestrictions)))
  }

  /** Returns the metadata of a namespace, which it adds for those of the application. */
  private findNamespaceMetadata(namespaceIndex: number, uri: string): NodeId {
    if (namespaceIndex === 0) {
      return NodeIdClass.newNumeric(0, ObjectIds.OPCUANamespaceMetadata)
    }
    if (namespaceIndex === 1) {
      return this.serverNamespace.metadata.nodeId
    }
    const nodeId = NodeIdClass.newString(1, `NamespaceMetadata.${namespaceIndex}`)
    this.addNamespaceMetadata({
      nodeId,
      uri,
      version: undefined,
      publicationDate: MIN_DATE_TIME,
      // The application may have added nodes of a standard, and only some of them.
      isSubset: true,
      staticNodeIdTypes: [],
      getPropertyId: name => makeChildId(nodeId, name),
    }).metadata.rename(new QualifiedName(namespaceIndex, uri))
    return nodeId
  }

  private getNamespaceUris(): string[] {
    return [...((this.namespaceArray.read(AttributeId.Value).value as Variant).value as string[])]
  }

  /**
   * Sets `Server/ServerStatus/BuildInfo`. `OpcUaServer.start()` calls it with its configuration. What is
   * not given is not known: the texts are empty then, and `BuildDate` is `MinDateTime`.
   */
  setBuildInfo(description: BuildDescription): void {
    this.buildInfo = createBuildInfo(description)
    this.buildInfoSetters.forEach(set => set(this.buildInfo))
  }

  /** Adds `Server/ServerStatus` with a variable for each of its fields (OPC UA Part 5 §7.6 and §7.7). */
  private populateServerStatus(serverId: NodeId): void {
    const startTime = new Date()

    const createStatus = (): ServerStatusDataType => {
      const status = new ServerStatusDataType()
      status.startTime = startTime
      status.currentTime = new Date()
      status.state = this.serverState
      status.buildInfo = this.buildInfo
      status.secondsTillShutdown = this.getSecondsTillShutdown()
      status.shutdownReason = new LocalizedText(undefined, this.shutdown.reason ?? '')
      return status
    }

    const add = (parentId: NodeId, id: number, browseName: string, dataTypeId: number, value: Variant): VariableNode => {
      const node = this.addVariable(
        NodeIdClass.newNumeric(0, id), browseName, NodeIdClass.newNumeric(0, dataTypeId), value, -1,
      )
      this.addReference(parentId, NodeIdClass.newNumeric(0, ReferenceTypeIds.HasComponent), node.nodeId)
      return node
    }
    /** Adds a variable whose value is determined whenever it is read. */
    const addLive = (parentId: NodeId, id: number, browseName: string, dataTypeId: number, getValue: () => Variant) => {
      const node = add(parentId, id, browseName, dataTypeId, getValue())
      node.setValueProvider(getValue)
      return node
    }

    const { nodeId: statusId } = addLive(
      serverId, ObjectIds.Server_ServerStatus, 'ServerStatus', DataTypeIds.ServerStatusDataType,
      () => Variant.newFrom(ExtensionObject.newBinary(createStatus())),
    )
    add(statusId, ObjectIds.Server_ServerStatus_StartTime, 'StartTime', DataTypeIds.UtcTime, Variant.newFrom(startTime))
    addLive(statusId, ObjectIds.Server_ServerStatus_CurrentTime, 'CurrentTime', DataTypeIds.UtcTime,
      () => Variant.newFrom(new Date()))
    // Most clients' keep-alive reads it (e.g. UA-.NETStandard) to detect a shutdown announcement.
    addLive(statusId, ObjectIds.Server_ServerStatus_State, 'State', DataTypeIds.ServerState,
      () => Variant.newFrom(uaInt32(this.serverState)))
    addLive(statusId, ObjectIds.Server_ServerStatus_SecondsTillShutdown, 'SecondsTillShutdown', DataTypeIds.UInt32,
      () => Variant.newFrom(uaUint32(this.getSecondsTillShutdown())))
    addLive(statusId, ObjectIds.Server_ServerStatus_ShutdownReason, 'ShutdownReason', DataTypeIds.LocalizedText,
      () => Variant.newFrom(createStatus().shutdownReason))

    const addBuildInfo = (
      parentId: NodeId, id: number, browseName: string, dataTypeId: number, getValue: (buildInfo: BuildInfo) => Variant,
    ): NodeId => {
      const node = add(parentId, id, browseName, dataTypeId, getValue(this.buildInfo))
      this.buildInfoSetters.push(buildInfo => node.setValue(getValue(buildInfo)))
      return node.nodeId
    }
    const buildInfoId = addBuildInfo(
      statusId, ObjectIds.Server_ServerStatus_BuildInfo, 'BuildInfo', DataTypeIds.BuildInfo,
      buildInfo => Variant.newFrom(ExtensionObject.newBinary(buildInfo)),
    )
    addBuildInfo(buildInfoId, ObjectIds.BuildInfo_ProductName, 'ProductName', DataTypeIds.String,
      ({ productName }) => Variant.newFrom(productName))
    addBuildInfo(buildInfoId, ObjectIds.BuildInfo_ProductUri, 'ProductUri', DataTypeIds.String,
      ({ productUri }) => Variant.newFrom(productUri))
    addBuildInfo(buildInfoId, ObjectIds.BuildInfo_ManufacturerName, 'ManufacturerName', DataTypeIds.String,
      ({ manufacturerName }) => Variant.newFrom(manufacturerName))
    addBuildInfo(buildInfoId, ObjectIds.BuildInfo_SoftwareVersion, 'SoftwareVersion', DataTypeIds.String,
      ({ softwareVersion }) => Variant.newFrom(softwareVersion))
    addBuildInfo(buildInfoId, ObjectIds.BuildInfo_BuildNumber, 'BuildNumber', DataTypeIds.String,
      ({ buildNumber }) => Variant.newFrom(buildNumber))
    addBuildInfo(buildInfoId, ObjectIds.BuildInfo_BuildDate, 'BuildDate', DataTypeIds.UtcTime,
      ({ buildDate }) => Variant.newFrom(buildDate))
  }

  /** Rounded up, so that 0 means that the server may shut down at any moment, or that nothing is planned. */
  private getSecondsTillShutdown(): number {
    const seconds = Math.ceil(((this.shutdown.time?.getTime() ?? 0) - Date.now()) / 1_000)
    return Math.min(Math.max(seconds, 0), MAX_UINT32)
  }

  /**
   * Read a single attribute from a node.
   * Returns `BadNodeIdUnknown` when the node does not exist.
   * Returns `BadAttributeIdInvalid` when the attribute is not defined.
   */
  read(nodeId: NodeId, attributeId: number): DataValue {
    const node = this.nodes.get(nodeId.toString())
    if (node === undefined) {
      return new DataValue(undefined, StatusCode.BadNodeIdUnknown)
    }
    return node.read(attributeId)
  }

  /**
   * Write a single attribute of a node.
   * Returns `BadNodeIdUnknown` when the node does not exist.
   */
  write(nodeId: NodeId, attributeId: number, value: DataValue): StatusCode {
    const node = this.nodes.get(nodeId.toString())
    if (node === undefined) {
      return StatusCode.BadNodeIdUnknown
    }
    return node.write(attributeId, value)
  }

  /** Look up a node by NodeId. Returns `undefined` when absent. */
  getNode(nodeId: NodeId): OpcUaNode | undefined {
    return this.nodes.get(nodeId.toString())
  }

  /**
   * Returns `true` when `candidateTypeId` is `baseTypeId` or a (transitive)
   * subtype of it, walking the `HasSubtype` Reference hierarchy.
   *
   * Used to evaluate the `includeSubtypes` flag on Browse's ReferenceType
   * filter and on TranslateBrowsePathsToNodeIds's RelativePathElement.
   */
  isSameOrSubtypeOf(candidateTypeId: NodeId, baseTypeId: NodeId): boolean {
    if (candidateTypeId.toString() === baseTypeId.toString()) {
      return true
    }
    const seen = new Set<string>()
    let current = candidateTypeId
    for (;;) {
      const key = current.toString()
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      const node = this.getNode(current)
      if (node === undefined) {
        return false
      }
      const parentRef = node
        .getReferences()
        .find(r => !r.isForward && r.referenceTypeId.toString() === HAS_SUBTYPE.toString())
      if (parentRef === undefined) {
        return false
      }
      if (parentRef.targetNodeId.toString() === baseTypeId.toString()) {
        return true
      }
      current = parentRef.targetNodeId
    }
  }

  /**
   * Add an Object node to the address space.
   * @param eventNotifier - {@link EventNotifierFlags}; clients can subscribe to the Events of the
   * Object if `SubscribeToEvents` is set
   * @returns The created node
   */
  addObject(
    nodeId: NodeId,
    browseName: string,
    displayName?: string,
    description?: string,
    eventNotifier: number = 0,
  ): ObjectNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, displayName ?? browseName)
    const desc = description === undefined ? undefined : new LocalizedText(undefined, description)
    const node = new ObjectNode(nodeId, qn, lt, desc, eventNotifier)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /**
   * Add a Variable node to the address space.
   * @param dataTypeId - NodeId of the data type (e.g. `NodeId.newNumeric(0, 12)` for String)
   * @param value - Initial variant value
   * @param valueRank - -1 = scalar, 1 = 1-D array
   * @returns The created node
   */
  addVariable(
    nodeId: NodeId,
    browseName: string,
    dataTypeId: NodeId,
    value: Variant,
    valueRank: number = -1,
    displayName?: string,
    accessLevel: number = AccessLevelFlags.CurrentRead,
    description?: string,
    accessLevelEx: number = 0,
  ): VariableNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, displayName ?? browseName)
    const desc = description === undefined ? undefined : new LocalizedText(undefined, description)
    const node = new VariableNode(nodeId, qn, lt, dataTypeId, value, valueRank, accessLevel, desc, accessLevelEx)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /** Add an ObjectType node to the address space. */
  addObjectType(nodeId: NodeId, browseName: string, isAbstract = false, displayName?: string): ObjectTypeNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, displayName ?? browseName)
    const node = new ObjectTypeNode(nodeId, qn, lt, isAbstract)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /** Add a VariableType node to the address space. */
  addVariableType(
    nodeId: NodeId,
    browseName: string,
    dataTypeId: NodeId,
    valueRank = -2,
    isAbstract = false,
    displayName?: string,
  ): VariableTypeNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, displayName ?? browseName)
    const node = new VariableTypeNode(nodeId, qn, lt, dataTypeId, valueRank, isAbstract)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /** Add a ReferenceType node to the address space. */
  addReferenceType(
    nodeId: NodeId,
    browseName: string,
    inverseName: string,
    isAbstract = false,
    symmetric = false,
  ): ReferenceTypeNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, browseName)
    const node = new ReferenceTypeNode(nodeId, qn, lt, inverseName, isAbstract, symmetric)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /** Add a DataType node to the address space. */
  addDataType(nodeId: NodeId, browseName: string, isAbstract = false): DataTypeNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, browseName)
    const node = new DataTypeNode(nodeId, qn, lt, isAbstract)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /**
   * Adds a type of Event (an ObjectType) with the fields that its Events have in addition to those of
   * the supertype.
   *
   * @param nodeId - NodeId of the new type
   * @param browseName - Name of the type, e.g. `BatchFinishedEventType`
   * @param supertypeId - BaseEventType (`ns=0;i=2041`) or a subtype of it
   * @param fields - DataType and ValueRank by name of the field. The names are in the namespace of `nodeId`.
   * @see OPC UA Part 5 §6.4
   */
  addEventType(
    nodeId: NodeId,
    browseName: string,
    supertypeId: NodeId,
    fields: Readonly<Record<string, ValueType>> = {},
  ): ObjectTypeNode {
    if (!this.isSameOrSubtypeOf(supertypeId, NodeIdClass.newNumeric(0, ObjectTypeIds.BaseEventType))) {
      throw new Error(`addEventType: ${supertypeId.toString()} is not a type of Event`)
    }
    for (const [name, { dataType }] of Object.entries(fields)) {
      this.checkDataType(dataType, `field "${name}" of ${browseName}`)
    }
    const node = this.addObjectType(nodeId, browseName)
    this.addReference(supertypeId, HAS_SUBTYPE, nodeId)
    for (const [name, { dataType, valueRank }] of Object.entries(fields)) {
      const field = this.addVariable(makeChildId(nodeId, name), name, dataType, Variant.newNull(), valueRank)
      this.addReference(nodeId, NodeIdClass.newNumeric(0, ReferenceTypeIds.HasProperty), field.nodeId)
      this.addReference(field.nodeId, HAS_TYPE_DEFINITION, PROPERTY_TYPE)
    }
    return node
  }

  /**
   * Defines what a Method does, and its arguments. Clients see them in the Properties `InputArguments`
   * and `OutputArguments`, which this adds. Without an implementation, calls fail with `Bad_NotSupported`.
   *
   * Clients can only call a Method on an Object that has a HasComponent Reference to it, or on an
   * instance of an ObjectType that has one.
   *
   * @param methodId - NodeId of a Method that was added with {@link addMethod}
   * @param implementation - Arguments and the function that executes the Method
   * @param argumentIds - NodeIds of the Properties, if they are defined by a specification
   * @throws If the Method is unknown or already implemented, or if a DataType is unknown
   */
  implementMethod(
    methodId: NodeId,
    implementation: MethodImplementation,
    argumentIds: { readonly inputArguments?: NodeId; readonly outputArguments?: NodeId } = {},
  ): void {
    const method = this.getNode(methodId)
    if (!(method instanceof MethodNode)) {
      throw new Error(`implementMethod: ${methodId.toString()} is not a Method`)
    }
    if (method.implementation !== undefined) {
      throw new Error(`implementMethod: ${methodId.toString()} is already implemented`)
    }
    const { inputArguments = [], outputArguments = [] } = implementation
    for (const { name, dataType } of [...inputArguments, ...outputArguments]) {
      this.checkDataType(dataType, `argument "${name}" of ${methodId.toString()}`)
    }
    this.addArgumentsProperty(
      method, argumentIds.inputArguments ?? makeChildId(methodId, 'InputArguments'), 'InputArguments', inputArguments,
    )
    this.addArgumentsProperty(
      method, argumentIds.outputArguments ?? makeChildId(methodId, 'OutputArguments'), 'OutputArguments', outputArguments,
    )
    method.implementation = implementation
  }

  private addArgumentsProperty(
    method: MethodNode,
    nodeId: NodeId,
    browseName: string,
    definitions: readonly MethodArgument[],
  ): void {
    if (definitions.length === 0) {
      return
    }
    const value = Variant.newFrom(definitions.map(definition => ExtensionObject.newBinary(makeArgument(definition))))
    const property = new VariableNode(
      nodeId,
      // The name is defined by the specification, whatever the namespace of the Method is.
      new QualifiedName(0, browseName),
      new LocalizedText(undefined, browseName),
      NodeIdClass.newNumeric(0, DataTypeIds.Argument),
      value,
      1,
    )
    this.nodes.set(nodeId.toString(), property)
    this.addReference(method.nodeId, NodeIdClass.newNumeric(0, ReferenceTypeIds.HasProperty), nodeId)
    this.addReference(nodeId, HAS_TYPE_DEFINITION, PROPERTY_TYPE)
  }

  /** Values of an unknown DataType could not be checked, so that every call or Event would fail later. */
  private checkDataType(dataType: NodeId, user: string): void {
    if (findBuiltInTypes(this, dataType) === undefined) {
      throw new Error(`Unknown DataType ${dataType.toString()} of ${user}. Add it with addDataType() and a HasSubtype Reference first.`)
    }
  }

  /** Add a Method node to the address space. Define what it does with {@link implementMethod}. */
  addMethod(nodeId: NodeId, browseName: string, executable = true, displayName?: string): MethodNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, displayName ?? browseName)
    const node = new MethodNode(nodeId, qn, lt, executable)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /** Add a View node to the address space. */
  addView(nodeId: NodeId, browseName: string, displayName?: string): ViewNode {
    const qn = new QualifiedName(nodeId.namespace, browseName)
    const lt = new LocalizedText(undefined, displayName ?? browseName)
    const node = new ViewNode(nodeId, qn, lt)
    this.nodes.set(nodeId.toString(), node)
    return node
  }

  /**
   * Adds a forward Reference from `sourceId` to `targetId`, and — when the
   * target node also exists locally — the matching inverse Reference.
   */
  addReference(sourceId: NodeId, referenceTypeId: NodeId, targetId: NodeId): void {
    const source = this.nodes.get(sourceId.toString())
    if (source === undefined) {
      throw new Error(`addReference: unknown source node ${sourceId.toString()}`)
    }
    source.addReference(referenceTypeId, targetId, true)

    const target = this.nodes.get(targetId.toString())
    if (target !== undefined) {
      target.addReference(referenceTypeId, sourceId, false)
    }
  }

  /** Reverts {@link addReference}. */
  removeReference(sourceId: NodeId, referenceTypeId: NodeId, targetId: NodeId): void {
    this.getNode(sourceId)?.removeReferences(targetId, { referenceTypeId, isForward: true })
    this.getNode(targetId)?.removeReferences(sourceId, { referenceTypeId, isForward: false })
  }

  /** Removes a node together with all References from and to it. Does nothing if it does not exist. */
  removeNode(nodeId: NodeId): void {
    this.getNode(nodeId)?.getReferences()
      .forEach(({ targetNodeId }) => this.getNode(targetNodeId)?.removeReferences(nodeId))
    this.nodes.delete(nodeId.toString())
  }

  // ---------------------------------------------------------------------------
  // Built-in ReferenceType hierarchy (OPC UA Part 3 §7, Part 5 §8.3)
  // ---------------------------------------------------------------------------

  private populateReferenceTypes(): void {
    const rt = (id: number) => NodeIdClass.newNumeric(0, id)

    this.addReferenceType(rt(ReferenceTypeIds.References), 'References', 'References', true, true)
    this.addReferenceType(
      rt(ReferenceTypeIds.HierarchicalReferences),
      'HierarchicalReferences',
      'HierarchicalReferences',
      true,
      false,
    )
    this.addReferenceType(
      rt(ReferenceTypeIds.NonHierarchicalReferences),
      'NonHierarchicalReferences',
      'NonHierarchicalReferences',
      true,
      false,
    )
    this.addReferenceType(rt(ReferenceTypeIds.HasChild), 'HasChild', 'ChildOf', true, false)
    this.addReferenceType(rt(ReferenceTypeIds.Organizes), 'Organizes', 'OrganizedBy', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasEventSource), 'HasEventSource', 'EventSourceOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasNotifier), 'HasNotifier', 'NotifierOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.Aggregates), 'Aggregates', 'AggregatedBy', true, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasSubtype), 'HasSubtype', 'HasSupertype', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasComponent), 'HasComponent', 'ComponentOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasProperty), 'HasProperty', 'PropertyOf', false, false)
    this.addReferenceType(
      rt(ReferenceTypeIds.HasOrderedComponent),
      'HasOrderedComponent',
      'OrderedComponentOf',
      false,
      false,
    )
    this.addReferenceType(rt(ReferenceTypeIds.HasTypeDefinition), 'HasTypeDefinition', 'TypeDefinitionOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasModellingRule), 'HasModellingRule', 'ModellingRuleOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasEncoding), 'HasEncoding', 'EncodingOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.HasDescription), 'HasDescription', 'DescriptionOf', false, false)
    this.addReferenceType(rt(ReferenceTypeIds.GeneratesEvent), 'GeneratesEvent', 'GeneratedBy', false, false)

    // HasSubtype's forward direction runs from supertype to subtype.
    const link = (parent: number, child: number) =>
      this.addReference(rt(parent), rt(ReferenceTypeIds.HasSubtype), rt(child))

    link(ReferenceTypeIds.References, ReferenceTypeIds.HierarchicalReferences)
    link(ReferenceTypeIds.References, ReferenceTypeIds.NonHierarchicalReferences)
    link(ReferenceTypeIds.HierarchicalReferences, ReferenceTypeIds.HasChild)
    link(ReferenceTypeIds.HierarchicalReferences, ReferenceTypeIds.Organizes)
    link(ReferenceTypeIds.HierarchicalReferences, ReferenceTypeIds.HasEventSource)
    link(ReferenceTypeIds.HierarchicalReferences, ReferenceTypeIds.HasNotifier)
    link(ReferenceTypeIds.HasChild, ReferenceTypeIds.Aggregates)
    link(ReferenceTypeIds.HasChild, ReferenceTypeIds.HasSubtype)
    link(ReferenceTypeIds.Aggregates, ReferenceTypeIds.HasComponent)
    link(ReferenceTypeIds.Aggregates, ReferenceTypeIds.HasProperty)
    link(ReferenceTypeIds.Aggregates, ReferenceTypeIds.HasOrderedComponent)
    link(ReferenceTypeIds.NonHierarchicalReferences, ReferenceTypeIds.HasTypeDefinition)
    link(ReferenceTypeIds.NonHierarchicalReferences, ReferenceTypeIds.HasModellingRule)
    link(ReferenceTypeIds.NonHierarchicalReferences, ReferenceTypeIds.HasEncoding)
    link(ReferenceTypeIds.NonHierarchicalReferences, ReferenceTypeIds.HasDescription)
    link(ReferenceTypeIds.NonHierarchicalReferences, ReferenceTypeIds.GeneratesEvent)
  }

  // ---------------------------------------------------------------------------
  // Representative ObjectType / VariableType / DataType nodes
  // ---------------------------------------------------------------------------

  private populateTypeSystem(): void {
    const ot = (id: number) => NodeIdClass.newNumeric(0, id)

    this.addObjectType(ot(ObjectTypeIds.BaseObjectType), 'BaseObjectType', true)
    this.addObjectType(ot(ObjectTypeIds.FolderType), 'FolderType', false)
    this.addReference(ot(ObjectTypeIds.BaseObjectType), NodeIdClass.newNumeric(0, ReferenceTypeIds.HasSubtype), ot(ObjectTypeIds.FolderType))
    this.addObjectType(ot(ObjectTypeIds.ServerType), 'ServerType', false)
    this.addReference(ot(ObjectTypeIds.BaseObjectType), NodeIdClass.newNumeric(0, ReferenceTypeIds.HasSubtype), ot(ObjectTypeIds.ServerType))
    this.addObjectType(ot(ObjectTypeIds.ServerCapabilitiesType), 'ServerCapabilitiesType', false)
    this.addReference(
      ot(ObjectTypeIds.BaseObjectType),
      NodeIdClass.newNumeric(0, ReferenceTypeIds.HasSubtype),
      ot(ObjectTypeIds.ServerCapabilitiesType),
    )
    for (const name of [
      'ServerDiagnosticsType', 'NamespacesType', 'NamespaceMetadataType', 'RoleSetType', 'RoleType',
    ] as const) {
      this.addObjectType(ot(ObjectTypeIds[name]), name)
      this.addReference(ot(ObjectTypeIds.BaseObjectType), HAS_SUBTYPE, ot(ObjectTypeIds[name]))
    }

    this.addVariableType(NodeIdClass.newNumeric(0, VariableTypeIds.BaseVariableType), 'BaseVariableType', nodeIdTypeId, -2, true)
    this.addVariableType(
      NodeIdClass.newNumeric(0, VariableTypeIds.BaseDataVariableType),
      'BaseDataVariableType',
      nodeIdTypeId,
      -2,
      false,
    )
    this.addVariableType(NodeIdClass.newNumeric(0, VariableTypeIds.PropertyType), 'PropertyType', nodeIdTypeId, -2, false)
    const varSubtype = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasSubtype)
    this.addReference(
      NodeIdClass.newNumeric(0, VariableTypeIds.BaseVariableType),
      varSubtype,
      NodeIdClass.newNumeric(0, VariableTypeIds.BaseDataVariableType),
    )
    this.addReference(
      NodeIdClass.newNumeric(0, VariableTypeIds.BaseVariableType),
      varSubtype,
      NodeIdClass.newNumeric(0, VariableTypeIds.PropertyType),
    )

    this.addDataType(NodeIdClass.newNumeric(0, DataTypeIds.BaseDataType), 'BaseDataType', true)
    const addDataTypes = (
      supertype: keyof typeof DataTypeIds,
      names: Array<keyof typeof DataTypeIds>,
      isAbstract = false,
    ) => {
      for (const name of names) {
        const id = NodeIdClass.newNumeric(0, DataTypeIds[name])
        this.addDataType(id, name, isAbstract)
        this.addReference(NodeIdClass.newNumeric(0, DataTypeIds[supertype]), HAS_SUBTYPE, id)
      }
    }
    addDataTypes('BaseDataType', ['Number', 'Structure', 'Enumeration'], true)
    addDataTypes('Number', ['Integer', 'UInteger'], true)
    addDataTypes('Number', ['Float', 'Double'])
    addDataTypes('Integer', ['SByte', 'Int16', 'Int32', 'Int64'])
    addDataTypes('UInteger', ['Byte', 'UInt16', 'UInt32', 'UInt64'])
    addDataTypes('BaseDataType', [
      'Boolean',
      'String',
      'DateTime',
      'Guid',
      'ByteString',
      'XmlElement',
      'NodeId',
      'ExpandedNodeId',
      'StatusCode',
      'QualifiedName',
      'LocalizedText',
      'DataValue',
      'DiagnosticInfo',
    ])
    addDataTypes('UInt32', ['IntegerId', 'PermissionType'])
    addDataTypes('UInt16', ['AccessRestrictionType'])
    addDataTypes('Double', ['Duration'])
    addDataTypes('DateTime', ['UtcTime'])
    addDataTypes('String', ['LocaleId', 'NumericRange'])
    addDataTypes('Enumeration', ['IdType', 'IdentityCriteriaType', 'MessageSecurityMode'])
    addDataTypes('Structure', [
      'Argument', 'TimeZoneDataType', 'RolePermissionType', 'IdentityMappingRuleType', 'ApplicationDescription',
      'SamplingIntervalDiagnosticsDataType', 'ServerDiagnosticsSummaryDataType', 'SessionDiagnosticsDataType',
      'SessionSecurityDiagnosticsDataType', 'ServiceCounterDataType', 'SubscriptionDiagnosticsDataType',
    ])

    addStandardEventTypes(this)
  }

  // ---------------------------------------------------------------------------
  // Root / Objects / Types entry points (OPC UA Part 3 §8.2.4)
  // ---------------------------------------------------------------------------

  private populateCoreStructure(): void {
    const organizes = NodeIdClass.newNumeric(0, ReferenceTypeIds.Organizes)
    const hasTypeDefinition = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasTypeDefinition)
    const folderType = NodeIdClass.newNumeric(0, ObjectTypeIds.FolderType)

    const root = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.RootFolder), 'Root')
    this.addReference(root.nodeId, hasTypeDefinition, folderType)

    const objects = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.ObjectsFolder), 'Objects')
    this.addReference(objects.nodeId, hasTypeDefinition, folderType)
    this.addReference(root.nodeId, organizes, objects.nodeId)

    const types = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.TypesFolder), 'Types')
    this.addReference(types.nodeId, hasTypeDefinition, folderType)
    this.addReference(root.nodeId, organizes, types.nodeId)

    const views = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.ViewsFolder), 'Views')
    this.addReference(views.nodeId, hasTypeDefinition, folderType)
    this.addReference(root.nodeId, organizes, views.nodeId)

    const objectTypesFolder = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.ObjectTypesFolder), 'ObjectTypes')
    this.addReference(objectTypesFolder.nodeId, hasTypeDefinition, folderType)
    this.addReference(types.nodeId, organizes, objectTypesFolder.nodeId)
    this.addReference(objectTypesFolder.nodeId, organizes, NodeIdClass.newNumeric(0, ObjectTypeIds.BaseObjectType))

    const variableTypesFolder = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.VariableTypesFolder), 'VariableTypes')
    this.addReference(variableTypesFolder.nodeId, hasTypeDefinition, folderType)
    this.addReference(types.nodeId, organizes, variableTypesFolder.nodeId)
    this.addReference(
      variableTypesFolder.nodeId,
      organizes,
      NodeIdClass.newNumeric(0, VariableTypeIds.BaseVariableType),
    )

    const dataTypesFolder = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.DataTypesFolder), 'DataTypes')
    this.addReference(dataTypesFolder.nodeId, hasTypeDefinition, folderType)
    this.addReference(types.nodeId, organizes, dataTypesFolder.nodeId)
    this.addReference(dataTypesFolder.nodeId, organizes, NodeIdClass.newNumeric(0, DataTypeIds.BaseDataType))

    const referenceTypesFolder = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.ReferenceTypesFolder), 'ReferenceTypes')
    this.addReference(referenceTypesFolder.nodeId, hasTypeDefinition, folderType)
    this.addReference(types.nodeId, organizes, referenceTypesFolder.nodeId)
    this.addReference(
      referenceTypesFolder.nodeId,
      organizes,
      NodeIdClass.newNumeric(0, ReferenceTypeIds.References),
    )

    const eventTypesFolder = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.EventTypesFolder), 'EventTypes')
    this.addReference(eventTypesFolder.nodeId, hasTypeDefinition, folderType)
    this.addReference(types.nodeId, organizes, eventTypesFolder.nodeId)
    this.addReference(eventTypesFolder.nodeId, organizes, NodeIdClass.newNumeric(0, ObjectTypeIds.BaseEventType))
  }

  // ---------------------------------------------------------------------------
  // Standard OPC UA Server object (OPC UA Part 5 §8)
  // ---------------------------------------------------------------------------

  private populateServerObject(): void {
    const hasComponent = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasComponent)
    const hasProperty = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasProperty)
    const hasTypeDefinition = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasTypeDefinition)
    const organizes = NodeIdClass.newNumeric(0, ReferenceTypeIds.Organizes)

    // ns=0;i=2253   Server  (Object)
    const server = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.Server),
      'Server',
      'Server',
      undefined,
      EventNotifierFlags.SubscribeToEvents,
    )
    this.addReference(server.nodeId, hasTypeDefinition, NodeIdClass.newNumeric(0, ObjectTypeIds.ServerType))
    this.addReference(NodeIdClass.newNumeric(0, ObjectIds.ObjectsFolder), organizes, server.nodeId)

    // ns=0;i=2254   ServerArray  (Variable, String[])
    this.serverArray = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.Server_ServerArray),
      'ServerArray',
      stringTypeId,
      Variant.newFrom([DEFAULT_APPLICATION_URI]),
      1,
    )
    this.addReference(server.nodeId, hasProperty, this.serverArray.nodeId)

    // ns=0;i=2255   NamespaceArray  (Variable, String[])
    this.namespaceArray = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.Server_NamespaceArray),
      'NamespaceArray',
      stringTypeId,
      Variant.newFrom([OPCUA_NAMESPACE_URI, DEFAULT_APPLICATION_URI]),
      1,
    )
    this.addReference(server.nodeId, hasProperty, this.namespaceArray.nodeId)

    this.populateServerStatus(server.nodeId)

    // ns=0;i=2267   ServiceLevel  (Variable, Byte) — 255 = fully available.
    const serviceLevel = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.Server_ServiceLevel),
      'ServiceLevel',
      NodeIdClass.newNumeric(0, 3 /* Byte */),
      Variant.newFrom(uaByte(255)),
      -1,
    )
    this.addReference(server.nodeId, hasProperty, serviceLevel.nodeId)

    // ns=0;i=2994   Auditing  (Variable, Boolean)
    const auditing = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.Server_Auditing),
      'Auditing',
      booleanTypeId,
      Variant.newFrom(false),
      -1,
    )
    this.addReference(server.nodeId, hasProperty, auditing.nodeId)

    // ns=0;i=2295   VendorServerInfo  (Object)
    const vendorServerInfo = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.Server_VendorServerInfo),
      'VendorServerInfo',
    )
    this.addReference(server.nodeId, hasComponent, vendorServerInfo.nodeId)

    // ns=0;i=2296   ServerRedundancy  (Object)
    const serverRedundancy = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.Server_ServerRedundancy),
      'ServerRedundancy',
    )
    this.addReference(server.nodeId, hasComponent, serverRedundancy.nodeId)

    // ns=0;i=2268   ServerCapabilities  (Object)
    const serverCapabilities = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.Server_ServerCapabilities),
      'ServerCapabilities',
    )
    this.addReference(
      serverCapabilities.nodeId,
      hasTypeDefinition,
      NodeIdClass.newNumeric(0, ObjectTypeIds.ServerCapabilitiesType),
    )
    this.addReference(server.nodeId, hasComponent, serverCapabilities.nodeId)

    const serverProfileArray = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_ServerProfileArray),
      'ServerProfileArray',
      stringTypeId,
      Variant.newFrom([CORE_2022_SERVER_FACET_URI]),
      1,
    )
    this.addReference(serverCapabilities.nodeId, hasProperty, serverProfileArray.nodeId)

    const localeIdArray = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_LocaleIdArray),
      'LocaleIdArray',
      stringTypeId,
      Variant.newFrom(['en']),
      1,
    )
    this.addReference(serverCapabilities.nodeId, hasProperty, localeIdArray.nodeId)

    const minSupportedSampleRate = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_MinSupportedSampleRate),
      'MinSupportedSampleRate',
      doubleTypeId,
      Variant.newFrom(uaDouble(MIN_SAMPLING_INTERVAL_MS)),
      -1,
    )
    this.addReference(serverCapabilities.nodeId, hasProperty, minSupportedSampleRate.nodeId)

    const addLimit = (parentId: NodeId, name: LimitName, browseName: string, id: number): void => {
      const dataTypeId = name === 'maxBrowseContinuationPoints' ? DataTypeIds.UInt16 : DataTypeIds.UInt32
      const node = this.addVariable(
        NodeIdClass.newNumeric(0, id), browseName, NodeIdClass.newNumeric(0, dataTypeId), makeLimit(name, DEFAULT_LIMITS[name]),
      )
      this.addReference(parentId, hasProperty, node.nodeId)
      this.limitNodes.set(name, node)
    }
    const addCapability = (name: LimitName, browseName: string, id: number): void =>
      addLimit(serverCapabilities.nodeId, name, browseName, id)
    addCapability('maxBrowseContinuationPoints', 'MaxBrowseContinuationPoints', ObjectIds.ServerCapabilities_MaxBrowseContinuationPoints)
    addCapability('maxSessions', 'MaxSessions', ObjectIds.ServerCapabilities_MaxSessions)
    addCapability('maxSubscriptions', 'MaxSubscriptions', ObjectIds.ServerCapabilities_MaxSubscriptions)
    addCapability('maxMonitoredItems', 'MaxMonitoredItems', ObjectIds.ServerCapabilities_MaxMonitoredItems)
    addCapability('maxSubscriptionsPerSession', 'MaxSubscriptionsPerSession', ObjectIds.ServerCapabilities_MaxSubscriptionsPerSession)
    addCapability(
      'maxMonitoredItemsPerSubscription', 'MaxMonitoredItemsPerSubscription', ObjectIds.ServerCapabilities_MaxMonitoredItemsPerSubscription,
    )

    // MaxArrayLength, MaxStringLength and MaxByteStringLength have to be left out, because the server has
    // no such limits (Part 5 §6.3.2).

    const maxMonitoredItemsQueueSize = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_MaxMonitoredItemsQueueSize),
      'MaxMonitoredItemsQueueSize',
      uint32TypeId,
      Variant.newFrom(uaUint32(MAX_MONITORED_ITEMS_QUEUE_SIZE)),
      -1,
    )
    this.addReference(serverCapabilities.nodeId, hasProperty, maxMonitoredItemsQueueSize.nodeId)

    // AggregateFunctions  (Object, Folder) — entry point to browse supported
    // AggregateFunctionType instances (Part 5 §6.3.2). Empty: this server does
    // not implement HistoryRead aggregates.
    const aggregateFunctions = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_AggregateFunctions),
      'AggregateFunctions',
    )
    this.addReference(
      aggregateFunctions.nodeId,
      hasTypeDefinition,
      NodeIdClass.newNumeric(0, ObjectTypeIds.FolderType),
    )
    this.addReference(serverCapabilities.nodeId, hasComponent, aggregateFunctions.nodeId)

    // ModellingRules  (Object, Folder)
    const modellingRules = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_ModellingRules),
      'ModellingRules',
    )
    this.addReference(modellingRules.nodeId, hasTypeDefinition, NodeIdClass.newNumeric(0, ObjectTypeIds.FolderType))
    this.addReference(serverCapabilities.nodeId, hasComponent, modellingRules.nodeId)

    // OperationLimits  (Object)
    const operationLimits = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.ServerCapabilities_OperationLimits),
      'OperationLimits',
    )
    this.addReference(serverCapabilities.nodeId, hasComponent, operationLimits.nodeId)

    addLimit(operationLimits.nodeId, 'maxNodesPerRead', 'MaxNodesPerRead', ObjectIds.OperationLimits_MaxNodesPerRead)
    addLimit(operationLimits.nodeId, 'maxNodesPerWrite', 'MaxNodesPerWrite', ObjectIds.OperationLimits_MaxNodesPerWrite)
    addLimit(operationLimits.nodeId, 'maxNodesPerMethodCall', 'MaxNodesPerMethodCall', ObjectIds.OperationLimits_MaxNodesPerMethodCall)
    addLimit(operationLimits.nodeId, 'maxNodesPerBrowse', 'MaxNodesPerBrowse', ObjectIds.OperationLimits_MaxNodesPerBrowse)
    addLimit(operationLimits.nodeId, 'maxNodesPerRegisterNodes', 'MaxNodesPerRegisterNodes', ObjectIds.OperationLimits_MaxNodesPerRegisterNodes)
    addLimit(operationLimits.nodeId, 'maxNodesPerTranslateBrowsePathsToNodeIds', 'MaxNodesPerTranslateBrowsePathsToNodeIds', ObjectIds.OperationLimits_MaxNodesPerTranslateBrowsePathsToNodeIds)
    addLimit(operationLimits.nodeId, 'maxMonitoredItemsPerCall', 'MaxMonitoredItemsPerCall', ObjectIds.OperationLimits_MaxMonitoredItemsPerCall)

    // ns=0;i=2274   ServerDiagnostics  (Object) — Base Info Fixed SamplingInterval CU:
    // `EnabledFlag` gates whether `SamplingIntervalDiagnosticsArray` is populated.
    // `wireSubscriptionDiagnostics()` (called from `OpcUaServer.start()`) hooks
    // the array up to live SubscriptionManager data.
    const serverDiagnostics = this.addObject(
      NodeIdClass.newNumeric(0, ObjectIds.Server_ServerDiagnostics),
      'ServerDiagnostics',
    )
    this.addReference(serverDiagnostics.nodeId, hasTypeDefinition, NodeIdClass.newNumeric(0, ObjectTypeIds.ServerDiagnosticsType))
    this.addReference(server.nodeId, hasComponent, serverDiagnostics.nodeId)

    this.serverDiagnosticsEnabledFlag = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.ServerDiagnostics_EnabledFlag),
      'EnabledFlag',
      NodeIdClass.newNumeric(0, DataTypeIds.Boolean),
      Variant.newFrom(false),
      -1,
      undefined,
      AccessLevelFlags.CurrentRead | AccessLevelFlags.CurrentWrite,
    )
    this.addReference(serverDiagnostics.nodeId, hasProperty, this.serverDiagnosticsEnabledFlag.nodeId)

    this.samplingIntervalDiagnosticsArray = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.ServerDiagnostics_SamplingIntervalDiagnosticsArray),
      'SamplingIntervalDiagnosticsArray',
      NodeIdClass.newNumeric(0, DataTypeIds.SamplingIntervalDiagnosticsDataType),
      samplingIntervalDiagnosticsVariant([]),
      1,
    )
    this.addReference(serverDiagnostics.nodeId, hasComponent, this.samplingIntervalDiagnosticsArray.nodeId)
    this.diagnosticsNodes = new DiagnosticsNodes(this)
    this.addReference(
      this.samplingIntervalDiagnosticsArray.nodeId,
      hasTypeDefinition,
      NodeIdClass.newNumeric(0, VariableTypeIds.SamplingIntervalDiagnosticsArrayType),
    )
    this.addReference(this.serverDiagnosticsEnabledFlag.nodeId, hasTypeDefinition, PROPERTY_TYPE)
  }

  // ---------------------------------------------------------------------------
  // Standard nodes of optional conformance units (Core 2022 Server Facet), which are
  // documented in doc/backlog/core-2022-server-facet/.
  // ---------------------------------------------------------------------------

  private populateOptionalExtras(): void {
    const hasComponent = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasComponent)
    const hasProperty = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasProperty)
    const hasTypeDefinition = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasTypeDefinition)
    const organizes = NodeIdClass.newNumeric(0, ReferenceTypeIds.Organizes)
    const hasSubtype = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasSubtype)
    const dateTimeTypeId = NodeIdClass.newNumeric(0, DataTypeIds.DateTime)

    const serverId = NodeIdClass.newNumeric(0, ObjectIds.Server)
    const objectsId = NodeIdClass.newNumeric(0, ObjectIds.ObjectsFolder)
    const typesId = NodeIdClass.newNumeric(0, ObjectIds.TypesFolder)
    const baseObjectTypeId = NodeIdClass.newNumeric(0, ObjectTypeIds.BaseObjectType)
    const baseVariableTypeId = NodeIdClass.newNumeric(0, VariableTypeIds.BaseVariableType)
    const baseDataTypeId = NodeIdClass.newNumeric(0, DataTypeIds.BaseDataType)

    // ── Base Info Estimated Return Time (ns=0;i=12885): EstimatedReturnTime
    //    property of Server. `MinDateTime` = no estimate known.
    const estimatedReturnTime = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.Server_EstimatedReturnTime),
      'EstimatedReturnTime',
      dateTimeTypeId,
      Variant.newFrom(MIN_DATE_TIME),
      -1,
    )
    this.estimatedReturnTime = estimatedReturnTime
    this.addReference(serverId, hasProperty, estimatedReturnTime.nodeId)

    // Register the ExtensionObject-encoded DataTypes used below as proper
    // DataType nodes (subtypes of Structure, organized under DataTypes).
    const registerStructureDataType = (id: number, name: string) => {
      this.addDataType(NodeIdClass.newNumeric(0, id), name, false)
      this.addReference(NodeIdClass.newNumeric(0, DataTypeIds.Structure), hasSubtype, NodeIdClass.newNumeric(0, id))
      this.addReference(NodeIdClass.newNumeric(0, ObjectIds.DataTypesFolder), organizes, NodeIdClass.newNumeric(0, id))
    }
    registerStructureDataType(887, 'EUInformation')
    registerStructureDataType(23498, 'CurrencyUnitType')

    // ── Base Info LocalTime (ns=0;i=17634): LocalTime property of Server,
    //    typed TimeZoneDataType (offset in minutes + DST flag).
    const localTimeValue = new TimeZoneDataType()
    localTimeValue.offset = 0
    localTimeValue.daylightSavingInOffset = false
    const localTime = this.addVariable(
      NodeIdClass.newNumeric(0, ObjectIds.Server_LocalTime),
      'LocalTime',
      NodeIdClass.newNumeric(0, 8912 /* TimeZoneDataType */),
      Variant.newFrom(new ExtensionObject(NodeIdClass.newNumeric(0, 8912), 1, localTimeValue)),
      -1,
    )
    this.addReference(serverId, hasProperty, localTime.nodeId)

    // ── Base Info Locations Object: entry point for location information.
    const locations = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.Locations), 'Locations')
    this.addReference(locations.nodeId, hasTypeDefinition, NodeIdClass.newNumeric(0, ObjectTypeIds.FolderType))
    this.addReference(objectsId, organizes, locations.nodeId)

    // ── Base Info Namespace Metadata: one NamespaceMetadataType Object for ns=0 and ns=1.
    const namespaces = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.Server_Namespaces), 'Namespaces')
    this.addReference(namespaces.nodeId, hasTypeDefinition, NodeIdClass.newNumeric(0, ObjectTypeIds.NamespacesType))
    this.addReference(serverId, hasComponent, namespaces.nodeId)
    this.addNamespaceMetadata({
      nodeId: NodeIdClass.newNumeric(0, ObjectIds.OPCUANamespaceMetadata),
      uri: OPCUA_NAMESPACE_URI,
      version: OPCUA_NAMESPACE_VERSION,
      publicationDate: OPCUA_NAMESPACE_PUBLICATION_DATE,
      isSubset: true,
      staticNodeIdTypes: [NodeIdType.Numeric],
      getPropertyId: name => NodeIdClass.newNumeric(0, ObjectIds[`OPCUANamespaceMetadata_${name}`]),
    })
    const serverMetadataId = NodeIdClass.newString(1, 'NamespaceMetadata')
    this.serverNamespace = this.addNamespaceMetadata({
      nodeId: serverMetadataId,
      uri: DEFAULT_APPLICATION_URI,
      // The nodes belong to this server only, so there is no version of them, and none is static.
      version: undefined,
      publicationDate: MIN_DATE_TIME,
      isSubset: false,
      staticNodeIdTypes: [],
      getPropertyId: name => makeChildId(serverMetadataId, name),
    })

    // ── Base Info OptionSet: OptionSetType VariableType (ns=0;i=11487).
    this.addVariableType(NodeIdClass.newNumeric(0, VariableTypeIds.OptionSetType), 'OptionSetType', uint32TypeId, -1, false)
    this.addReference(baseVariableTypeId, hasSubtype, NodeIdClass.newNumeric(0, VariableTypeIds.OptionSetType))

    // ── Base Info Selection List: SelectionListType VariableType (ns=0;i=16309).
    this.addVariableType(
      NodeIdClass.newNumeric(0, VariableTypeIds.SelectionListType),
      'SelectionListType',
      baseDataTypeId,
      -2,
      false,
    )
    this.addReference(baseVariableTypeId, hasSubtype, NodeIdClass.newNumeric(0, VariableTypeIds.SelectionListType))

    // ── Address Space Interfaces: InterfaceTypes Folder (ns=0;i=17708),
    //    BaseInterfaceType (ns=0;i=17602), HasInterface (ns=0;i=17603).
    const interfaceTypesFolder = this.addObject(NodeIdClass.newNumeric(0, ObjectIds.InterfaceTypesFolder), 'InterfaceTypes')
    this.addReference(interfaceTypesFolder.nodeId, hasTypeDefinition, NodeIdClass.newNumeric(0, ObjectTypeIds.FolderType))
    this.addReference(typesId, organizes, interfaceTypesFolder.nodeId)
    this.addObjectType(NodeIdClass.newNumeric(0, ObjectTypeIds.BaseInterfaceType), 'BaseInterfaceType', true)
    this.addReference(baseObjectTypeId, hasSubtype, NodeIdClass.newNumeric(0, ObjectTypeIds.BaseInterfaceType))
    this.addReference(
      interfaceTypesFolder.nodeId,
      organizes,
      NodeIdClass.newNumeric(0, ObjectTypeIds.BaseInterfaceType),
    )
    this.addReferenceType(NodeIdClass.newNumeric(0, ReferenceTypeIds.HasInterface), 'HasInterface', 'InterfaceOf', false, false)
    this.addReference(
      NodeIdClass.newNumeric(0, ReferenceTypeIds.NonHierarchicalReferences),
      hasSubtype,
      NodeIdClass.newNumeric(0, ReferenceTypeIds.HasInterface),
    )

    // ── Address Space AddIn Reference: HasAddIn (ns=0;i=17604).
    this.addReferenceType(NodeIdClass.newNumeric(0, ReferenceTypeIds.HasAddIn), 'HasAddIn', 'AddInOf', false, false)
    this.addReference(
      NodeIdClass.newNumeric(0, ReferenceTypeIds.HasComponent),
      hasSubtype,
      NodeIdClass.newNumeric(0, ReferenceTypeIds.HasAddIn),
    )
  }

  /** Describes a namespace in `Server/Namespaces` (OPC UA Part 5 §6.3.13). */
  private addNamespaceMetadata(namespace: NamespaceDescription): { metadata: ObjectNode; uri: VariableNode } {
    const { nodeId, uri, version, publicationDate, isSubset, staticNodeIdTypes, getPropertyId } = namespace
    const metadata = this.addObject(nodeId, uri)
    this.addReference(nodeId, HAS_TYPE_DEFINITION, NodeIdClass.newNumeric(0, ObjectTypeIds.NamespaceMetadataType))
    this.addReference(
      NodeIdClass.newNumeric(0, ObjectIds.Server_Namespaces),
      NodeIdClass.newNumeric(0, ReferenceTypeIds.HasComponent),
      nodeId,
    )

    const addProperty = (name: NamespaceProperty, dataTypeId: number, value: Variant, valueRank = -1): VariableNode =>
      this.addMetadataProperty(nodeId, getPropertyId(name), name, dataTypeId, value, valueRank)
    const uriNode = addProperty('NamespaceUri', DataTypeIds.String, Variant.newFrom(uri))
    addProperty('NamespaceVersion', DataTypeIds.String, new Variant(STRING_TYPE, version))
    addProperty('NamespacePublicationDate', DataTypeIds.DateTime, Variant.newFrom(publicationDate))
    addProperty('IsNamespaceSubset', DataTypeIds.Boolean, Variant.newFrom(isSubset))
    addProperty('StaticNodeIdTypes', DataTypeIds.IdType, new Variant(INT32_TYPE, [...staticNodeIdTypes]), 1)
    addProperty('StaticNumericNodeIdRange', DataTypeIds.NumericRange, new Variant(STRING_TYPE, []), 1)
    addProperty('StaticStringNodeIdPattern', DataTypeIds.String, new Variant(STRING_TYPE, undefined))
    return { metadata, uri: uriNode }
  }

  private addMetadataProperty(
    metadataId: NodeId,
    nodeId: NodeId,
    name: NamespaceProperty | NamespaceAccessProperty,
    dataTypeId: number,
    value: Variant,
    valueRank: number,
  ): VariableNode {
    const property = this.addVariable(nodeId, name, NodeIdClass.newNumeric(0, dataTypeId), value, valueRank)
    // The name is defined by the specification, whatever the namespace of the NodeId is.
    property.rename(new QualifiedName(0, name))
    this.addReference(metadataId, NodeIdClass.newNumeric(0, ReferenceTypeIds.HasProperty), nodeId)
    this.addReference(nodeId, HAS_TYPE_DEFINITION, PROPERTY_TYPE)
    return property
  }
}

/** Well-known `HasSubtype` NodeId, used by {@link AddressSpace.isSameOrSubtypeOf}. */
const HAS_SUBTYPE = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasSubtype)
const HAS_TYPE_DEFINITION = NodeIdClass.newNumeric(0, ReferenceTypeIds.HasTypeDefinition)
const PROPERTY_TYPE = NodeIdClass.newNumeric(0, VariableTypeIds.PropertyType)

/** Derives the NodeId of a child from the one of its parent, e.g. `ns=2;s=Add.InputArguments`. */
function makeChildId(parentId: NodeId, name: string): NodeId {
  const { identifier } = parentId
  const parent = typeof identifier === 'string' ? identifier : parentId.toString()
  return NodeIdClass.newString(parentId.namespace, `${parent}.${name}`)
}

function makeArgument({ name, dataType, valueRank = -1, description }: MethodArgument): Argument {
  const argument = new Argument()
  argument.name = name
  argument.dataType = dataType
  argument.valueRank = valueRank
  // 0: the length of the dimension is not limited.
  argument.arrayDimensions = new Array<number>(Math.max(0, valueRank)).fill(0)
  argument.description = new LocalizedText(undefined, description ?? '')
  return argument
}

function createBuildInfo(description: BuildDescription): BuildInfo {
  const buildInfo = new BuildInfo()
  buildInfo.productUri = description.productUri ?? ''
  buildInfo.manufacturerName = description.manufacturerName ?? ''
  buildInfo.productName = description.productName ?? ''
  buildInfo.softwareVersion = description.softwareVersion ?? ''
  buildInfo.buildNumber = description.buildNumber ?? ''
  buildInfo.buildDate = description.buildDate ?? MIN_DATE_TIME
  return buildInfo
}
