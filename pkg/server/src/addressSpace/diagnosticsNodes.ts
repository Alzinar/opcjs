import {
  AccessRestrictionFlags,
  BuiltInType,
  ExtensionObject,
  type IOpcType,
  NodeId,
  PermissionFlags,
  QualifiedName,
  ServerDiagnosticsSummaryDataType,
  Variant,
} from 'opcjs-base'

import type {
  DiagnosticsSource, SessionDiagnosticsSource, SubscriptionDiagnosticsSource,
} from '../diagnostics/diagnosticsSource.js'
import type { DiagnosticsObserver } from '../diagnostics/serverDiagnostics.js'
import type { AddressSpace } from './addressSpace.js'
import {
  type DiagnosticsField, SESSION_FIELDS, SESSION_SECURITY_FIELDS, SUBSCRIPTION_FIELDS, SUMMARY_FIELDS,
} from './diagnosticsFields.js'
import type { OpcUaNode, VariableNode } from './node.js'
import { forSecurityAdmin } from './roleSet.js'
import { DataTypeIds, ObjectIds, ObjectTypeIds, ReferenceTypeIds, VariableTypeIds } from './wellKnownIds.js'

const SERVER_DIAGNOSTICS = ns0(ObjectIds.Server_ServerDiagnostics)
const SUMMARY = ns0(ObjectIds.ServerDiagnostics_ServerDiagnosticsSummary)
const SUBSCRIPTIONS = ns0(ObjectIds.ServerDiagnostics_SubscriptionDiagnosticsArray)
const SESSIONS_SUMMARY = ns0(ObjectIds.ServerDiagnostics_SessionsDiagnosticsSummary)
const SESSIONS = ns0(ObjectIds.SessionsDiagnosticsSummary_SessionDiagnosticsArray)
const SECURITY_OF_SESSIONS = ns0(ObjectIds.SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray)

const HAS_COMPONENT = ns0(ReferenceTypeIds.HasComponent)
const HAS_PROPERTY = ns0(ReferenceTypeIds.HasProperty)
const HAS_TYPE_DEFINITION = ns0(ReferenceTypeIds.HasTypeDefinition)
const HAS_SUBTYPE = ns0(ReferenceTypeIds.HasSubtype)

const { EncryptionRequired, ApplyRestrictionsToBrowse } = AccessRestrictionFlags

type DataTypeName = keyof typeof DataTypeIds

/**
 * The nodes of `Server/ServerDiagnostics` (OPC UA Part 5 §6.3.3), except for the sampling intervals.
 *
 * Those of single Sessions and Subscriptions only exist while the server collects diagnostics. All values
 * are calculated when they are read.
 */
export class DiagnosticsNodes implements DiagnosticsObserver {
  private source?: DiagnosticsSource
  /** Whether there are nodes for Sessions and Subscriptions. */
  private hasDynamicNodes = false
  /** Nodes to remove with a Session or Subscription, by {@link NodeId.toString} or subscriptionId. */
  private readonly dynamicNodes = new Map<string | number, NodeId[]>()

  constructor(private readonly addressSpace: AddressSpace) {
    this.addTypes()
    this.addStaticNodes()
  }

  /** Sets where the values come from; undefined when the server stops. */
  setSource(source: DiagnosticsSource | undefined): void {
    this.setDynamicNodes(false)
    this.source = source
  }

  /** Adds or removes the nodes of single Sessions and Subscriptions. */
  setDynamicNodes(isEnabled: boolean): void {
    if (isEnabled === this.hasDynamicNodes) {
      return
    }
    this.hasDynamicNodes = isEnabled
    if (isEnabled) {
      this.source?.getSessions().forEach(session => this.onSessionCreated(session))
      this.source?.getSubscriptions().forEach(subscription => this.onSubscriptionCreated(subscription))
    } else {
      [...this.dynamicNodes.keys()].forEach(key => this.removeNodes(key))
    }
  }

  onSessionCreated(session: SessionDiagnosticsSource): void {
    if (!this.hasDynamicNodes) {
      return
    }
    const { sessionId } = session
    const added: NodeId[] = [sessionId]
    this.dynamicNodes.set(sessionId.toString(), added)
    this.addressSpace.addObject(sessionId, session.name)
    this.setType(sessionId, ObjectTypeIds.SessionDiagnosticsObjectType)
    this.addressSpace.addReference(SESSIONS_SUMMARY, HAS_COMPONENT, sessionId)

    const diagnostics = this.addStructure(
      child(sessionId, 'SessionDiagnostics'), 'SessionDiagnostics', 'SessionDiagnosticsDataType',
      VariableTypeIds.SessionDiagnosticsVariableType, SESSION_FIELDS, session.getDiagnostics, added,
    )
    this.link(sessionId, diagnostics)
    this.link(SESSIONS, diagnostics)

    const secret: NodeId[] = []
    const security = this.addStructure(
      child(sessionId, 'SessionSecurityDiagnostics'), 'SessionSecurityDiagnostics', 'SessionSecurityDiagnosticsDataType',
      VariableTypeIds.SessionSecurityDiagnosticsType, SESSION_SECURITY_FIELDS, session.getSecurityDiagnostics, secret,
    )
    this.link(sessionId, security)
    this.link(SECURITY_OF_SESSIONS, security)

    const roles = this.addVariable(child(sessionId, 'CurrentRoleIds'), 'CurrentRoleIds', 'NodeId', true, () =>
      new Variant(BuiltInType.NodeId, [...session.getRoleIds()]))
    this.setType(roles.nodeId, VariableTypeIds.PropertyType)
    this.addressSpace.addReference(sessionId, HAS_PROPERTY, roles.nodeId)
    secret.push(roles.nodeId)
    secret.forEach(nodeId => this.restrictToAdministrators(this.addressSpace.getNode(nodeId)))
    added.push(...secret)

    const subscriptions = this.addArray(
      getSubscriptionArrayId(sessionId), 'SubscriptionDiagnosticsArray', 'SubscriptionDiagnosticsDataType',
      VariableTypeIds.SubscriptionDiagnosticsArrayType, session.getSubscriptions,
    )
    this.link(sessionId, subscriptions)
    added.push(subscriptions)
  }

  onSessionEnded(sessionId: NodeId): void {
    this.removeNodes(sessionId.toString())
  }

  onSubscriptionCreated(subscription: SubscriptionDiagnosticsSource): void {
    if (!this.hasDynamicNodes) {
      return
    }
    const { subscriptionId, sessionId } = subscription
    const added: NodeId[] = []
    this.dynamicNodes.set(subscriptionId, added)
    const diagnostics = this.addStructure(
      getSubscriptionNodeId(subscriptionId), String(subscriptionId), 'SubscriptionDiagnosticsDataType',
      VariableTypeIds.SubscriptionDiagnosticsType, SUBSCRIPTION_FIELDS, subscription.getDiagnostics, added,
    )
    this.link(SUBSCRIPTIONS, diagnostics)
    this.linkToSession(diagnostics, sessionId)
  }

  onSubscriptionTransferred({ subscriptionId, sessionId }: SubscriptionDiagnosticsSource, previousSessionId: NodeId): void {
    if (this.dynamicNodes.has(subscriptionId)) {
      const nodeId = getSubscriptionNodeId(subscriptionId)
      this.addressSpace.removeReference(getSubscriptionArrayId(previousSessionId), HAS_COMPONENT, nodeId)
      this.linkToSession(nodeId, sessionId)
    }
  }

  onSubscriptionDeleted(subscriptionId: number): void {
    this.removeNodes(subscriptionId)
  }

  /** The Session may have ended, unlike the Subscription. */
  private linkToSession(subscription: NodeId, sessionId: NodeId): void {
    const arrayId = getSubscriptionArrayId(sessionId)
    if (this.addressSpace.getNode(arrayId) !== undefined) {
      this.link(arrayId, subscription)
    }
  }

  private removeNodes(key: string | number): void {
    this.dynamicNodes.get(key)?.forEach(nodeId => this.addressSpace.removeNode(nodeId))
    this.dynamicNodes.delete(key)
  }

  private addTypes(): void {
    for (const name of ['SessionsDiagnosticsSummaryType', 'SessionDiagnosticsObjectType'] as const) {
      this.addressSpace.addObjectType(ns0(ObjectTypeIds[name]), name)
      this.addressSpace.addReference(ns0(ObjectTypeIds.BaseObjectType), HAS_SUBTYPE, ns0(ObjectTypeIds[name]))
    }
    const addVariableType = (name: keyof typeof VariableTypeIds, dataType: DataTypeName, valueRank = -1): void => {
      this.addressSpace.addVariableType(ns0(VariableTypeIds[name]), name, ns0(DataTypeIds[dataType]), valueRank)
      this.addressSpace.addReference(
        ns0(VariableTypeIds.BaseDataVariableType), HAS_SUBTYPE, ns0(VariableTypeIds[name]),
      )
    }
    addVariableType('ServerDiagnosticsSummaryType', 'ServerDiagnosticsSummaryDataType')
    addVariableType('SamplingIntervalDiagnosticsArrayType', 'SamplingIntervalDiagnosticsDataType', 1)
    addVariableType('SubscriptionDiagnosticsArrayType', 'SubscriptionDiagnosticsDataType', 1)
    addVariableType('SubscriptionDiagnosticsType', 'SubscriptionDiagnosticsDataType')
    addVariableType('SessionDiagnosticsArrayType', 'SessionDiagnosticsDataType', 1)
    addVariableType('SessionDiagnosticsVariableType', 'SessionDiagnosticsDataType')
    addVariableType('SessionSecurityDiagnosticsArrayType', 'SessionSecurityDiagnosticsDataType', 1)
    addVariableType('SessionSecurityDiagnosticsType', 'SessionSecurityDiagnosticsDataType')
  }

  private addStaticNodes(): void {
    const zeros = new ServerDiagnosticsSummaryDataType()
    SUMMARY_FIELDS.forEach(({ browseName }) => Object.assign(zeros, { [toPropertyName(browseName)]: 0 }))
    this.addStructure(
      SUMMARY, 'ServerDiagnosticsSummary', 'ServerDiagnosticsSummaryDataType',
      VariableTypeIds.ServerDiagnosticsSummaryType, SUMMARY_FIELDS, () => this.source?.getSummary() ?? zeros, [],
      name => ns0(ObjectIds[`ServerDiagnosticsSummary_${name}` as keyof typeof ObjectIds]),
    )
    this.link(SERVER_DIAGNOSTICS, SUMMARY)

    this.link(SERVER_DIAGNOSTICS, this.addArray(
      SUBSCRIPTIONS, 'SubscriptionDiagnosticsArray', 'SubscriptionDiagnosticsDataType',
      VariableTypeIds.SubscriptionDiagnosticsArrayType,
      () => this.getSource()?.getSubscriptions().map(subscription => subscription.getDiagnostics()),
    ))

    this.addressSpace.addObject(SESSIONS_SUMMARY, 'SessionsDiagnosticsSummary')
    this.setType(SESSIONS_SUMMARY, ObjectTypeIds.SessionsDiagnosticsSummaryType)
    this.link(SERVER_DIAGNOSTICS, SESSIONS_SUMMARY)
    this.link(SESSIONS_SUMMARY, this.addArray(
      SESSIONS, 'SessionDiagnosticsArray', 'SessionDiagnosticsDataType', VariableTypeIds.SessionDiagnosticsArrayType,
      () => this.getSource()?.getSessions().map(session => session.getDiagnostics()),
    ))
    this.link(SESSIONS_SUMMARY, this.addArray(
      SECURITY_OF_SESSIONS, 'SessionSecurityDiagnosticsArray', 'SessionSecurityDiagnosticsDataType',
      VariableTypeIds.SessionSecurityDiagnosticsArrayType,
      () => this.getSource()?.getSessions().map(session => session.getSecurityDiagnostics()),
    ))
    this.restrictToAdministrators(this.addressSpace.getNode(SECURITY_OF_SESSIONS))
  }

  /** The arrays are empty unless the server collects diagnostics. */
  private getSource(): DiagnosticsSource | undefined {
    return this.hasDynamicNodes ? this.source : undefined
  }

  /** Adds a Variable with a structure, and one for each of its fields. Appends all of them to `added`. */
  private addStructure<T extends IOpcType>(
    nodeId: NodeId,
    name: string,
    dataType: DataTypeName,
    typeDefinition: number,
    fields: readonly DiagnosticsField<T>[],
    getStructure: () => T,
    added: NodeId[],
    getFieldId = (fieldName: string): NodeId => child(nodeId, fieldName),
  ): NodeId {
    this.addVariable(nodeId, name, dataType, false, () => Variant.newFrom(ExtensionObject.newBinary(getStructure())))
    this.setType(nodeId, typeDefinition)
    added.push(nodeId)
    for (const { browseName, dataType: fieldType, isArray, getValue } of fields) {
      const fieldId = getFieldId(browseName)
      this.addVariable(fieldId, browseName, fieldType, isArray, () => getValue(getStructure()))
      this.setType(fieldId, VariableTypeIds.BaseDataVariableType)
      this.link(nodeId, fieldId)
      added.push(fieldId)
    }
    return nodeId
  }

  private addArray(
    nodeId: NodeId,
    name: string,
    dataType: DataTypeName,
    typeDefinition: number,
    getStructures: () => IOpcType[] | undefined,
  ): NodeId {
    this.addVariable(nodeId, name, dataType, true, () =>
      new Variant(
        BuiltInType.ExtensionObject, (getStructures() ?? []).map(structure => ExtensionObject.newBinary(structure)),
      ))
    this.setType(nodeId, typeDefinition)
    return nodeId
  }

  private addVariable(
    nodeId: NodeId, name: string, dataType: DataTypeName, isArray: boolean, getValue: () => Variant,
  ): VariableNode {
    const variable = this.addressSpace.addVariable(
      nodeId, name, ns0(DataTypeIds[dataType]), Variant.newNull(), isArray ? 1 : -1,
    )
    // The names are defined by the specification, whatever the namespace of the NodeId is.
    variable.rename(new QualifiedName(0, name))
    variable.setValueProvider(getValue)
    return variable
  }

  private setType(nodeId: NodeId, typeId: number): void {
    this.addressSpace.addReference(nodeId, HAS_TYPE_DEFINITION, ns0(typeId))
  }

  private link(parent: NodeId, component: NodeId): void {
    this.addressSpace.addReference(parent, HAS_COMPONENT, component)
  }

  /**
   * Security-related diagnostics are only for authorized users on encrypted channels (OPC UA Part 5
   * §6.3.4). Set on the node itself, so that it does not turn on the access control of the address space.
   */
  private restrictToAdministrators(node: OpcUaNode | undefined): void {
    node?.setRolePermissions(forSecurityAdmin(PermissionFlags.Browse | PermissionFlags.Read))
    node?.setAccessRestrictions(EncryptionRequired | ApplyRestrictionsToBrowse)
  }
}

function getSubscriptionNodeId(subscriptionId: number): NodeId {
  return NodeId.newString(1, `ServerDiagnostics.Subscription.${subscriptionId}`)
}

function getSubscriptionArrayId(sessionId: NodeId): NodeId {
  return child(sessionId, 'SubscriptionDiagnosticsArray')
}

function child(parent: NodeId, name: string): NodeId {
  return NodeId.newString(parent.namespace, `${String(parent.identifier)}.${name}`)
}

function toPropertyName(browseName: string): string {
  return browseName[0].toLowerCase() + browseName.slice(1)
}

function ns0(id: number): NodeId {
  return NodeId.newNumeric(0, id)
}
