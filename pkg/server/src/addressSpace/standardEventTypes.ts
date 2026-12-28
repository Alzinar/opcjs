import { NodeId, Variant } from 'opcjs-base'

import type { AddressSpace } from './addressSpace.js'
import { DataTypeIds, MethodIds, ObjectTypeIds, ReferenceTypeIds, VariableTypeIds } from './wellKnownIds.js'

type DataTypeName = keyof typeof DataTypeIds
/** Name, NodeId, DataType and ValueRank of a field, and the values below it. */
type Field = {
  readonly name: string
  readonly id: number
  readonly dataType: DataTypeName
  readonly valueRank?: number
  /** Fields that have children are components, all others are Properties. */
  readonly children?: readonly Field[]
}

/** OPC UA Part 5 §6.4.2. */
const BASE_EVENT_FIELDS: readonly Field[] = [
  { name: 'EventId', id: 2042, dataType: 'ByteString' },
  { name: 'EventType', id: 2043, dataType: 'NodeId' },
  { name: 'SourceNode', id: 2044, dataType: 'NodeId' },
  { name: 'SourceName', id: 2045, dataType: 'String' },
  { name: 'Time', id: 2046, dataType: 'UtcTime' },
  { name: 'ReceiveTime', id: 2047, dataType: 'UtcTime' },
  { name: 'LocalTime', id: 3190, dataType: 'TimeZoneDataType' },
  { name: 'Message', id: 2050, dataType: 'LocalizedText' },
  { name: 'Severity', id: 2051, dataType: 'UInt16' },
  { name: 'ConditionClassId', id: 31771, dataType: 'NodeId' },
  { name: 'ConditionClassName', id: 31772, dataType: 'LocalizedText' },
  { name: 'ConditionSubClassId', id: 31773, dataType: 'NodeId', valueRank: 1 },
  { name: 'ConditionSubClassName', id: 31774, dataType: 'LocalizedText', valueRank: 1 },
]

/** OPC UA Part 9 §5.5.2. */
const CONDITION_FIELDS: readonly Field[] = [
  { name: 'ConditionName', id: 9009, dataType: 'String' },
  { name: 'BranchId', id: 9010, dataType: 'NodeId' },
  { name: 'Retain', id: 3874, dataType: 'Boolean' },
  {
    name: 'EnabledState',
    id: 9011,
    dataType: 'LocalizedText',
    children: [{ name: 'Id', id: 9012, dataType: 'Boolean' }],
  },
  {
    name: 'Quality',
    id: 9020,
    dataType: 'StatusCode',
    children: [{ name: 'SourceTimestamp', id: 9021, dataType: 'UtcTime' }],
  },
  {
    name: 'LastSeverity',
    id: 9022,
    dataType: 'UInt16',
    children: [{ name: 'SourceTimestamp', id: 9023, dataType: 'UtcTime' }],
  },
  {
    name: 'Comment',
    id: 9024,
    dataType: 'LocalizedText',
    children: [{ name: 'SourceTimestamp', id: 9025, dataType: 'UtcTime' }],
  },
  { name: 'ClientUserId', id: 9026, dataType: 'String' },
]

/**
 * Adds the types of those Events that the server raises itself, BaseEventType, which all Events are
 * derived from, and ConditionType with its refresh Methods.
 */
export function addStandardEventTypes(addressSpace: AddressSpace): void {
  addType(addressSpace, 'BaseEventType', ObjectTypeIds.BaseObjectType, BASE_EVENT_FIELDS)
  addType(addressSpace, 'SystemEventType', ObjectTypeIds.BaseEventType)
  addType(addressSpace, 'RefreshStartEventType', ObjectTypeIds.SystemEventType)
  addType(addressSpace, 'RefreshEndEventType', ObjectTypeIds.SystemEventType)
  addType(addressSpace, 'RefreshRequiredEventType', ObjectTypeIds.SystemEventType)
  addType(addressSpace, 'EventQueueOverflowEventType', ObjectTypeIds.BaseEventType)
  addType(addressSpace, 'ConditionType', ObjectTypeIds.BaseEventType, CONDITION_FIELDS)

  addressSpace.addReferenceType(ns0(ReferenceTypeIds.AlwaysGeneratesEvent), 'AlwaysGeneratesEvent', 'AlwaysGeneratedBy')
  addressSpace.addReference(
    ns0(ReferenceTypeIds.GeneratesEvent),
    ns0(ReferenceTypeIds.HasSubtype),
    ns0(ReferenceTypeIds.AlwaysGeneratesEvent),
  )
  const refreshMethods = [
    ['ConditionRefresh', MethodIds.ConditionType_ConditionRefresh],
    ['ConditionRefresh2', MethodIds.ConditionType_ConditionRefresh2],
  ] as const
  for (const [name, id] of refreshMethods) {
    addressSpace.addMethod(ns0(id), name)
    addressSpace.addReference(ns0(ObjectTypeIds.ConditionType), ns0(ReferenceTypeIds.HasComponent), ns0(id))
    for (const eventType of [ObjectTypeIds.RefreshStartEventType, ObjectTypeIds.RefreshEndEventType]) {
      addressSpace.addReference(ns0(id), ns0(ReferenceTypeIds.AlwaysGeneratesEvent), ns0(eventType))
    }
  }
}

function addType(
  addressSpace: AddressSpace,
  name: keyof typeof ObjectTypeIds,
  supertypeId: number,
  fields: readonly Field[] = [],
): void {
  const typeId = ns0(ObjectTypeIds[name])
  addressSpace.addObjectType(typeId, name, true)
  addressSpace.addReference(ns0(supertypeId), ns0(ReferenceTypeIds.HasSubtype), typeId)
  addFields(addressSpace, typeId, fields)
}

function addFields(addressSpace: AddressSpace, parentId: NodeId, fields: readonly Field[]): void {
  for (const { name, id, dataType, valueRank, children } of fields) {
    const isProperty = children === undefined
    addressSpace.addVariable(ns0(id), name, ns0(DataTypeIds[dataType]), Variant.newNull(), valueRank)
    addressSpace.addReference(
      parentId,
      ns0(isProperty ? ReferenceTypeIds.HasProperty : ReferenceTypeIds.HasComponent),
      ns0(id),
    )
    addressSpace.addReference(
      ns0(id),
      ns0(ReferenceTypeIds.HasTypeDefinition),
      ns0(isProperty ? VariableTypeIds.PropertyType : VariableTypeIds.BaseDataVariableType),
    )
    addFields(addressSpace, ns0(id), children ?? [])
  }
}

function ns0(id: number): NodeId {
  return NodeId.newNumeric(0, id)
}
