import {
  BuiltInType,
  ExtensionObject,
  type IOpcType,
  type ServerDiagnosticsSummaryDataType,
  type SessionDiagnosticsDataType,
  type SessionSecurityDiagnosticsDataType,
  type SubscriptionDiagnosticsDataType,
  Variant,
  type VariantArrayValue,
  type VariantValue,
} from 'opcjs-base'

import type { DataTypeIds } from './wellKnownIds.js'

/** Component of a VariableType whose fields are also Variables (OPC UA Part 5 §7.8 to §7.16). */
export type DiagnosticsField<T> = {
  readonly browseName: string
  readonly dataType: keyof typeof DataTypeIds
  readonly isArray: boolean
  getValue(structure: T): Variant
}

const BUILT_IN_TYPES = {
  ApplicationDescription: BuiltInType.ExtensionObject,
  Boolean: BuiltInType.Boolean,
  Byte: BuiltInType.Byte,
  ByteString: BuiltInType.ByteString,
  Duration: BuiltInType.Double,
  LocaleId: BuiltInType.String,
  MessageSecurityMode: BuiltInType.Int32,
  NodeId: BuiltInType.NodeId,
  ServiceCounterDataType: BuiltInType.ExtensionObject,
  String: BuiltInType.String,
  UInt32: BuiltInType.UInt32,
  UtcTime: BuiltInType.DateTime,
} as const

type FieldType = keyof typeof BUILT_IN_TYPES

function field<T>(name: keyof T & string, dataType: FieldType, isArray = false): DiagnosticsField<T> {
  return {
    browseName: name[0].toUpperCase() + name.slice(1),
    dataType,
    isArray,
    getValue: structure => {
      const value: unknown = structure[name]
      return BUILT_IN_TYPES[dataType] === BuiltInType.ExtensionObject
        ? Variant.newFrom(ExtensionObject.newBinary(value as IOpcType))
        : new Variant(BUILT_IN_TYPES[dataType], value as VariantValue | VariantArrayValue)
    },
  }
}

function fields<T>(dataType: FieldType, names: readonly (keyof T & string)[]): DiagnosticsField<T>[] {
  return names.map(name => field<T>(name, dataType))
}

export const SUMMARY_FIELDS = fields<ServerDiagnosticsSummaryDataType>('UInt32', [
  'serverViewCount', 'currentSessionCount', 'cumulatedSessionCount', 'securityRejectedSessionCount',
  'rejectedSessionCount', 'sessionTimeoutCount', 'sessionAbortCount', 'publishingIntervalCount',
  'currentSubscriptionCount', 'cumulatedSubscriptionCount', 'securityRejectedRequestsCount', 'rejectedRequestsCount',
])

export const SESSION_FIELDS: readonly DiagnosticsField<SessionDiagnosticsDataType>[] = [
  field('sessionId', 'NodeId'),
  field('sessionName', 'String'),
  field('clientDescription', 'ApplicationDescription'),
  field('serverUri', 'String'),
  field('endpointUrl', 'String'),
  field('localeIds', 'LocaleId', true),
  field('maxResponseMessageSize', 'UInt32'),
  field('actualSessionTimeout', 'Duration'),
  field('clientConnectionTime', 'UtcTime'),
  field('clientLastContactTime', 'UtcTime'),
  ...fields<SessionDiagnosticsDataType>('UInt32', [
    'currentSubscriptionsCount', 'currentMonitoredItemsCount', 'currentPublishRequestsInQueue',
    'unauthorizedRequestCount',
  ]),
  ...fields<SessionDiagnosticsDataType>('ServiceCounterDataType', [
    'totalRequestCount', 'readCount', 'historyReadCount', 'writeCount', 'historyUpdateCount', 'callCount',
    'createMonitoredItemsCount', 'modifyMonitoredItemsCount', 'setMonitoringModeCount', 'setTriggeringCount',
    'deleteMonitoredItemsCount', 'createSubscriptionCount', 'modifySubscriptionCount', 'setPublishingModeCount',
    'publishCount', 'republishCount', 'transferSubscriptionsCount', 'deleteSubscriptionsCount', 'addNodesCount',
    'addReferencesCount', 'deleteNodesCount', 'deleteReferencesCount', 'browseCount', 'browseNextCount',
    'translateBrowsePathsToNodeIdsCount', 'queryFirstCount', 'queryNextCount', 'registerNodesCount',
    'unregisterNodesCount',
  ]),
]

export const SESSION_SECURITY_FIELDS: readonly DiagnosticsField<SessionSecurityDiagnosticsDataType>[] = [
  field('sessionId', 'NodeId'),
  field('clientUserIdOfSession', 'String'),
  field('clientUserIdHistory', 'String', true),
  field('authenticationMechanism', 'String'),
  field('encoding', 'String'),
  field('transportProtocol', 'String'),
  field('securityMode', 'MessageSecurityMode'),
  field('securityPolicyUri', 'String'),
  field('clientCertificate', 'ByteString'),
]

export const SUBSCRIPTION_FIELDS: readonly DiagnosticsField<SubscriptionDiagnosticsDataType>[] = [
  field('sessionId', 'NodeId'),
  field('priority', 'Byte'),
  field('publishingInterval', 'Duration'),
  field('publishingEnabled', 'Boolean'),
  ...fields<SubscriptionDiagnosticsDataType>('UInt32', [
    'subscriptionId', 'maxKeepAliveCount', 'maxLifetimeCount', 'maxNotificationsPerPublish', 'modifyCount',
    'enableCount', 'disableCount', 'republishRequestCount', 'republishMessageRequestCount', 'republishMessageCount',
    'transferRequestCount', 'transferredToAltClientCount', 'transferredToSameClientCount', 'publishRequestCount',
    'dataChangeNotificationsCount', 'eventNotificationsCount', 'notificationsCount', 'latePublishRequestCount',
    'currentKeepAliveCount', 'currentLifetimeCount', 'unacknowledgedMessageCount', 'discardedMessageCount',
    'monitoredItemCount', 'disabledMonitoredItemCount', 'monitoringQueueOverflowCount', 'nextSequenceNumber',
    'eventQueueOverflowCount',
  ]),
]
