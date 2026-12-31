import { BuiltInType, ExtensionObject, NodeId, Variant } from 'opcjs-base'
import type { VariantArrayValue } from 'opcjs-base'

import { containsDiagnosticInfo } from '../services/diagnosticInfoValue.js'
import type { IAddressSpace } from './iAddressSpace.js'
import { DataTypeIds, ReferenceTypeIds } from './wellKnownIds.js'

const HAS_SUBTYPE = NodeId.newNumeric(0, ReferenceTypeIds.HasSubtype).toString()

const SIGNED_INTEGERS = [BuiltInType.SByte, BuiltInType.Int16, BuiltInType.Int32, BuiltInType.Int64]
const UNSIGNED_INTEGERS = [BuiltInType.Byte, BuiltInType.UInt16, BuiltInType.UInt32, BuiltInType.UInt64]
const INTEGERS = [...SIGNED_INTEGERS, ...UNSIGNED_INTEGERS]
const NUMBERS = [...INTEGERS, BuiltInType.Float, BuiltInType.Double]

/** Built-in types of the values of those DataTypes in namespace 0 that are not a built-in type themselves. */
const ABSTRACT_DATA_TYPES = new Map<number, readonly BuiltInType[]>([
  [DataTypeIds.Number, NUMBERS],
  [DataTypeIds.Integer, INTEGERS],
  [DataTypeIds.UInteger, UNSIGNED_INTEGERS],
  [DataTypeIds.Enumeration, [BuiltInType.Int32]],
])

/** Built-in types whose scalar values can be null, so that a client may send an empty Variant. */
const NULLABLE_TYPES: ReadonlySet<BuiltInType> = new Set([
  BuiltInType.String,
  BuiltInType.ByteString,
  BuiltInType.XmlElement,
  BuiltInType.NodeId,
  BuiltInType.ExpandedNodeId,
  BuiltInType.QualifiedName,
  BuiltInType.LocalizedText,
  BuiltInType.ExtensionObject,
])

/** Whether values of a built-in type are numbers. */
export function isNumericType(type: BuiltInType): boolean {
  return NUMBERS.includes(type)
}

/** DataType and ValueRank of a value, as in the Attributes of a Variable. */
export type ValueType = {
  readonly dataType: NodeId
  /** -1 (scalar) by default. */
  readonly valueRank?: number
}

/**
 * Finds the built-in types that values of a DataType can have.
 *
 * @returns `'any'` for BaseDataType, and `undefined` if the address space does not know the DataType
 */
export function findBuiltInTypes(
  addressSpace: IAddressSpace,
  dataType: NodeId,
): readonly BuiltInType[] | 'any' | undefined {
  const seen = new Set<string>()
  let current: NodeId | undefined = dataType
  while (current !== undefined && !seen.has(current.toString())) {
    seen.add(current.toString())
    if (current.namespace === 0 && typeof current.identifier === 'number') {
      const id: number = current.identifier
      if (id === DataTypeIds.BaseDataType) {
        return 'any'
      }
      if (id >= BuiltInType.Boolean && id <= BuiltInType.DiagnosticInfo) {
        return [id]
      }
      const types = ABSTRACT_DATA_TYPES.get(id)
      if (types !== undefined) {
        return types
      }
    }
    current = addressSpace
      .getNode(current)
      ?.getReferences()
      .find(reference => !reference.isForward && reference.referenceTypeId.toString() === HAS_SUBTYPE)
      ?.targetNodeId
  }
  return undefined
}

/**
 * Checks that a value has the given type.
 *
 * @returns The value, or `undefined` if the type does not match. A ByteString is converted if an
 * array of Byte is expected, because both are the same to some clients (OPC UA Part 4 §5.12.2.4).
 */
export function matchValueType(
  addressSpace: IAddressSpace,
  value: Variant,
  { dataType, valueRank = -1 }: ValueType,
): Variant | undefined {
  // Clients cannot decode a DiagnosticInfo in a Variant.
  if (containsDiagnosticInfo(value)) {
    return undefined
  }
  const types = findBuiltInTypes(addressSpace, dataType)
  if (types === undefined) {
    return undefined
  }
  if (types === 'any') {
    return value.isNull() || matchesRank(value, valueRank) ? value : undefined
  }
  if (value.isNull()) {
    const canBeNull = (valueRank !== -1 && valueRank !== -3) || types.some(type => NULLABLE_TYPES.has(type))
    return canBeNull ? value : undefined
  }
  if (value.value instanceof Uint8Array && types.includes(BuiltInType.Byte) && !types.includes(BuiltInType.ByteString)) {
    const bytes = new Variant(BuiltInType.Byte, Array.from(value.value) as VariantArrayValue)
    return matchesRank(bytes, valueRank) ? bytes : undefined
  }
  if (!types.includes(value.type) || !matchesRank(value, valueRank)) {
    return undefined
  }
  return hasStructureType(addressSpace, value, dataType) ? value : undefined
}

function matchesRank(value: Variant, valueRank: number): boolean {
  if (!value.isArray()) {
    return valueRank < 0
  }
  const rank = Math.max(1, value.arrayDimensions?.length ?? 1)
  switch (valueRank) {
    case -1:
      return false
    case -2:
    case 0:
      return true
    case -3:
      return rank === 1
    default:
      return rank === valueRank
  }
}

/**
 * Whether all structures in `value` are of type `dataType`. Those that could not be decoded are
 * accepted, because their DataType is not known.
 */
function hasStructureType(addressSpace: IAddressSpace, value: Variant, dataType: NodeId): boolean {
  // The types of custom structures cannot be told from the ID of their class.
  if (value.type !== BuiltInType.ExtensionObject || dataType.namespace !== 0) {
    return true
  }
  const elements: unknown[] = Array.isArray(value.value) ? value.value.flat() : [value.value]
  return elements.every(
    element =>
      !(element instanceof ExtensionObject) ||
      element.data === undefined ||
      addressSpace.isSameOrSubtypeOf(NodeId.newNumeric(0, element.data.getTypeId()), dataType) ||
      dataType.identifier === DataTypeIds.Structure,
  )
}
