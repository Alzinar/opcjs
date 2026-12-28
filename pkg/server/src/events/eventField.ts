import { BuiltInType, DataValue, NodeId, NumericRange, StatusCode, Variant } from 'opcjs-base'
import type { SimpleAttributeOperand } from 'opcjs-base'

import { findBuiltInTypes } from '../addressSpace/dataTypes.js'
import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { AttributeId } from '../addressSpace/node.js'
import type { VariableNode } from '../addressSpace/node.js'
import { applyIndexRange } from '../services/indexRangeUtil.js'
import { BASE_EVENT_TYPE, findEventField, formatFieldName } from './eventFields.js'
import type { ServerEvent } from './serverEvent.js'

/** Reads a value of an Event; null if the Event does not have it. */
export type EventFieldReader = (event: ServerEvent) => Variant

/**
 * Checks an operand that selects a field of an Event.
 *
 * @returns A function that reads the field, or the StatusCode that tells the client what is wrong
 * @see OPC UA Part 4 §7.22.3, Table 145
 */
export function compileEventField(
  addressSpace: IAddressSpace,
  operand: SimpleAttributeOperand,
): EventFieldReader | StatusCode {
  const { typeDefinitionId, attributeId, indexRange } = operand
  const browsePath = operand.browsePath ?? []
  if (
    addressSpace.getNode(typeDefinitionId) === undefined ||
    !addressSpace.isSameOrSubtypeOf(typeDefinitionId, BASE_EVENT_TYPE)
  ) {
    return StatusCode.BadTypeDefinitionInvalid
  }
  // Fields of BaseEventType are looked up in all Events, whatever type they are defined in.
  const isAnyType = typeDefinitionId.toString() === BASE_EVENT_TYPE.toString()
  const hasType = (event: ServerEvent): boolean =>
    isAnyType || addressSpace.isSameOrSubtypeOf(event.eventType, typeDefinitionId)

  if (browsePath.length === 0) {
    // The NodeId of the Condition that the Event reports (OPC UA Part 9 §5.5.2).
    return attributeId === AttributeId.NodeId
      ? event => (hasType(event) ? Variant.newFrom(event.condition?.conditionId) : Variant.newNull())
      : StatusCode.BadAttributeIdInvalid
  }
  if (browsePath.some(element => !element?.name)) {
    return StatusCode.BadBrowseNameInvalid
  }
  const field = findEventField(addressSpace, typeDefinitionId, browsePath)
  if (field === undefined) {
    return StatusCode.BadNodeIdUnknown
  }
  if (attributeId !== AttributeId.Value) {
    return StatusCode.BadAttributeIdInvalid
  }
  if (indexRange) {
    if (NumericRange.parse(indexRange) === undefined) {
      return StatusCode.BadIndexRangeInvalid
    }
    if (!canHaveIndexRange(addressSpace, field)) {
      return StatusCode.BadTypeMismatch
    }
  }

  const name = formatFieldName(browsePath)
  return event => {
    const value = hasType(event) ? event.fields.get(name) : undefined
    return value === undefined
      ? Variant.newNull()
      : (applyIndexRange(new DataValue(value, StatusCode.Good), indexRange).value ?? Variant.newNull())
  }
}

/** Whether the value can be an array; Strings and ByteStrings count as arrays. */
function canHaveIndexRange(addressSpace: IAddressSpace, field: VariableNode): boolean {
  if (field.read(AttributeId.ValueRank).value?.value !== -1) {
    return true
  }
  const dataType = field.read(AttributeId.DataType).value?.value
  const types = dataType instanceof NodeId ? findBuiltInTypes(addressSpace, dataType) : undefined
  return (
    types === undefined ||
    types === 'any' ||
    types.includes(BuiltInType.String) ||
    types.includes(BuiltInType.ByteString)
  )
}
