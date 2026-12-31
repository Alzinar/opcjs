import { BuiltInType, ExpandedNodeId, LocalizedText, NodeId, QualifiedName, Variant } from 'opcjs-base'
import type { VariantValue } from 'opcjs-base'

/** Types that values are converted to if they are compared, the most preferred first (OPC UA Part 4 §7.7.3, Table 122). */
const PRECEDENCE: readonly BuiltInType[] = [
  BuiltInType.Double,
  BuiltInType.Float,
  BuiltInType.Int64,
  BuiltInType.UInt64,
  BuiltInType.Int32,
  BuiltInType.UInt32,
  BuiltInType.StatusCode,
  BuiltInType.Int16,
  BuiltInType.UInt16,
  BuiltInType.SByte,
  BuiltInType.Byte,
  BuiltInType.Boolean,
  BuiltInType.Guid,
  BuiltInType.String,
  BuiltInType.ExpandedNodeId,
  BuiltInType.NodeId,
  BuiltInType.LocalizedText,
  BuiltInType.QualifiedName,
]

/** Range of the integer types. */
const INTEGER_RANGES = new Map<BuiltInType, readonly [bigint, bigint]>([
  [BuiltInType.SByte, [-(2n ** 7n), 2n ** 7n - 1n]],
  [BuiltInType.Byte, [0n, 2n ** 8n - 1n]],
  [BuiltInType.Int16, [-(2n ** 15n), 2n ** 15n - 1n]],
  [BuiltInType.UInt16, [0n, 2n ** 16n - 1n]],
  [BuiltInType.Int32, [-(2n ** 31n), 2n ** 31n - 1n]],
  [BuiltInType.UInt32, [0n, 2n ** 32n - 1n]],
  [BuiltInType.Int64, [-(2n ** 63n), 2n ** 63n - 1n]],
  [BuiltInType.UInt64, [0n, 2n ** 64n - 1n]],
])

const DECIMAL_INTEGER = /^\s*[+-]?\d+\s*$/

/** A value that `<`, `>` and `===` can compare. */
type Comparable = number | bigint | string | boolean

/** Whether the value does not exist: no field, or an empty Variant, String, ByteString etc. */
export function isNull(value: Variant): boolean {
  return value.isNull() || value.value === undefined || value.value === null
}

/** Compares two values. Returns a negative, zero or positive number, or undefined if they have no common order. */
export function compareValues(left: Variant, right: Variant): number | undefined {
  const [a, b] = toCommonType(toScalar(left), toScalar(right)) ?? []
  if (a === undefined || b === undefined || !isOrdered(a.type)) {
    return undefined
  }
  const [x, y] = [toComparable(a), toComparable(b)]
  if (x === undefined || y === undefined || Number.isNaN(x) || Number.isNaN(y)) {
    return undefined
  }
  return x < y ? -1 : x > y ? 1 : 0
}

/** Whether two values are equal. Values of different types are converted if there is an implicit conversion. */
export function areEqual(left: Variant, right: Variant): boolean {
  const [scalarLeft, scalarRight] = [toScalar(left), toScalar(right)]
  if (scalarLeft.isArray() || scalarRight.isArray()) {
    return areArraysEqual(scalarLeft, scalarRight)
  }
  const [a, b] = toCommonType(scalarLeft, scalarRight) ?? []
  if (a === undefined || b === undefined) {
    return false
  }
  const [x, y] = [toComparable(a), toComparable(b)]
  return x !== undefined && x === y
}

/** Returns the bits of an integer, or undefined if the value is not an integer. */
export function toInteger(value: Variant): bigint | undefined {
  const scalar = toScalar(value)
  return INTEGER_RANGES.has(scalar.type) && !scalar.isArray() ? BigInt(scalar.value as number | bigint) : undefined
}

/** Makes an integer of the larger one of two integer types. The bits are kept, and higher ones cut off. */
export function makeInteger(bits: bigint, left: BuiltInType, right: BuiltInType): Variant {
  const type = getBitCount(left) >= getBitCount(right) ? left : right
  const isSigned = (INTEGER_RANGES.get(type)?.[0] ?? 0n) < 0n
  const value = isSigned ? BigInt.asIntN(getBitCount(type), bits) : BigInt.asUintN(getBitCount(type), bits)
  return new Variant(type, isLargeInteger(type) ? value : Number(value))
}

/** Returns the text of a String, or of a type that is implicitly converted to a String. */
export function toText(value: Variant): string | undefined {
  const text = convert(toScalar(value), BuiltInType.String)?.value
  return typeof text === 'string' ? text : undefined
}

/** An array with one element is implicitly converted to that element. */
function toScalar(value: Variant): Variant {
  return Array.isArray(value.value) && value.value.length === 1 && !Array.isArray(value.value[0])
    ? new Variant(value.type, value.value[0])
    : value
}

function areArraysEqual(left: Variant, right: Variant): boolean {
  if (!Array.isArray(left.value) || !Array.isArray(right.value) || left.value.length !== right.value.length) {
    return false
  }
  const [leftElements, rightElements]: unknown[][] = [left.value, right.value]
  return leftElements.every((element, index) =>
    areEqual(
      new Variant(left.type, element as VariantValue),
      new Variant(right.type, rightElements[index] as VariantValue),
    ),
  )
}

function toCommonType(left: Variant, right: Variant): [Variant, Variant] | undefined {
  if (left.isArray() || right.isArray()) {
    return undefined
  }
  if (left.type === right.type) {
    return [left, right]
  }
  const [leftRank, rightRank] = [PRECEDENCE.indexOf(left.type), PRECEDENCE.indexOf(right.type)]
  if (leftRank < 0 || rightRank < 0) {
    return undefined
  }
  const target = leftRank < rightRank ? left.type : right.type
  const [a, b] = [convert(left, target), convert(right, target)]
  return a && b && [a, b]
}

/** Converts a value if there is an implicit conversion (OPC UA Part 4 §7.7.3, Table 121). */
function convert(source: Variant, target: BuiltInType): Variant | undefined {
  const { type, value } = source
  if (type === target) {
    return source
  }
  if (value === undefined || value === null) {
    return undefined
  }
  if (target === BuiltInType.String) {
    // A String is preferred to these types only; all others have to be converted explicitly.
    if (value instanceof LocalizedText) {
      return new Variant(target, value.text)
    }
    if (value instanceof QualifiedName) {
      return new Variant(target, value.name)
    }
    return value instanceof NodeId || value instanceof ExpandedNodeId ? new Variant(target, value.toString()) : undefined
  }
  if (target === BuiltInType.ExpandedNodeId) {
    return value instanceof NodeId ? new Variant(target, new ExpandedNodeId(value)) : undefined
  }
  if (target === BuiltInType.LocalizedText) {
    return value instanceof QualifiedName ? new Variant(target, new LocalizedText(undefined, value.name)) : undefined
  }
  if (target === BuiltInType.Guid) {
    return type === BuiltInType.String ? new Variant(target, value) : undefined
  }
  if (target === BuiltInType.Boolean) {
    return typeof value === 'string' ? toBoolean(value) : undefined
  }
  if (target === BuiltInType.StatusCode) {
    return type === BuiltInType.UInt16 ? new Variant(target, Number(value) * 0x1_0000) : undefined
  }
  // Only an explicit conversion makes a number of a StatusCode.
  return type === BuiltInType.StatusCode ? undefined : toNumber(value, target)
}

function toBoolean(text: string): Variant | undefined {
  switch (text.toLowerCase()) {
    case 'true':
    case '1':
      return new Variant(BuiltInType.Boolean, true)
    case 'false':
    case '0':
      return new Variant(BuiltInType.Boolean, false)
    default:
      return undefined
  }
}

function toNumber(value: unknown, target: BuiltInType): Variant | undefined {
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean' && typeof value !== 'string') {
    return undefined
  }
  const range = INTEGER_RANGES.get(target)
  if (range === undefined) {
    const number = typeof value === 'string' && value.trim() === '' ? NaN : Number(value)
    return Number.isNaN(number) ? undefined : new Variant(target, number)
  }
  if (typeof value === 'string' && !DECIMAL_INTEGER.test(value)) {
    return undefined
  }
  const integer = BigInt(typeof value === 'string' ? value.trim().replace(/^\+/, '') : value)
  if (integer < range[0] || integer > range[1]) {
    return undefined
  }
  return new Variant(target, isLargeInteger(target) ? integer : Number(integer))
}

function toComparable({ type, value }: Variant): Comparable | undefined {
  switch (typeof value) {
    case 'number':
    case 'bigint':
    case 'boolean':
      // The value of a 64 bit integer may be either.
      return isLargeInteger(type) ? BigInt(value) : value
    case 'string':
      return type === BuiltInType.Guid ? value.toLowerCase() : value
    default:
  }
  // Empty Strings and ByteStrings are equal to null ones.
  if (value === undefined || value === null) {
    return type === BuiltInType.String || type === BuiltInType.ByteString ? '' : undefined
  }
  if (value instanceof Date) {
    return value.getTime()
  }
  if (value instanceof Uint8Array) {
    return Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('')
  }
  if (value instanceof LocalizedText) {
    return JSON.stringify([value.locale ?? '', value.text])
  }
  if (value instanceof QualifiedName) {
    return JSON.stringify([value.namespaceIndex, value.name])
  }
  return value instanceof NodeId || value instanceof ExpandedNodeId ? value.toString() : undefined
}

function isOrdered(type: BuiltInType): boolean {
  return (
    INTEGER_RANGES.has(type) ||
    type === BuiltInType.Float ||
    type === BuiltInType.Double ||
    type === BuiltInType.DateTime
  )
}

function isLargeInteger(type: BuiltInType): boolean {
  return type === BuiltInType.Int64 || type === BuiltInType.UInt64
}

function getBitCount(type: BuiltInType): number {
  switch (type) {
    case BuiltInType.SByte:
    case BuiltInType.Byte:
      return 8
    case BuiltInType.Int16:
    case BuiltInType.UInt16:
      return 16
    case BuiltInType.Int32:
    case BuiltInType.UInt32:
      return 32
    default:
      return 64
  }
}
