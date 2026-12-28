import {
  ContentFilterElementResult,
  ContentFilterResult,
  ElementOperand,
  FilterOperatorEnum,
  LiteralOperand,
  NodeId,
  SimpleAttributeOperand,
  StatusCode,
  Variant,
  ExpandedNodeId,
} from 'opcjs-base'
import type { ContentFilter, ContentFilterElement, ExtensionObject } from 'opcjs-base'

import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { compileEventField } from './eventField.js'
import { areEqual, compareValues, isNull, makeInteger, toInteger, toText } from './filterValues.js'
import { matchesLikePattern } from './likePattern.js'
import type { ServerEvent } from './serverEvent.js'

/** Result of an operator; null if it is unknown, e.g. because a field does not exist. */
type Truth = boolean | null
/** Reads the value of an operand; `elements` holds the results of the elements after the current one. */
type OperandReader = (event: ServerEvent, elements: readonly Variant[]) => Variant
type Operator = {
  /** Smallest and largest number of operands. */
  readonly operands: readonly [number, number]
  readonly evaluate: (operands: readonly Variant[], event: ServerEvent, addressSpace: IAddressSpace) => Truth | Variant
}
type CompiledElement = { readonly operator: Operator; readonly operands: readonly OperandReader[] }

/** Whether the client gets an Event. */
export type EventPredicate = (event: ServerEvent) => boolean

const compare = (isMatch: (order: number) => boolean): Operator => ({
  operands: [2, 2],
  evaluate: ([left, right]) => (isNull(left) || isNull(right) ? null : isTrueFor(compareValues(left, right), isMatch)),
})
const combineBits = (combine: (left: bigint, right: bigint) => bigint): Operator => ({
  operands: [2, 2],
  evaluate: ([left, right]) => {
    const [a, b] = [toInteger(left), toInteger(right)]
    return a === undefined || b === undefined ? null : makeInteger(combine(a, b), left.type, right.type)
  },
})

/** Supported operators. Cast, InView and RelatedTo are not; the latter two are not allowed for Events. */
const OPERATORS = new Map<FilterOperatorEnum, Operator>([
  [
    FilterOperatorEnum.Equals,
    { operands: [2, 2], evaluate: ([left, right]) => (isNull(left) || isNull(right) ? null : areEqual(left, right)) },
  ],
  [FilterOperatorEnum.IsNull, { operands: [1, 1], evaluate: ([value]) => isNull(value) }],
  [FilterOperatorEnum.GreaterThan, compare(order => order > 0)],
  [FilterOperatorEnum.LessThan, compare(order => order < 0)],
  [FilterOperatorEnum.GreaterThanOrEqual, compare(order => order >= 0)],
  [FilterOperatorEnum.LessThanOrEqual, compare(order => order <= 0)],
  [
    FilterOperatorEnum.Like,
    {
      operands: [2, 2],
      evaluate: ([value, pattern]) => {
        if (isNull(value) || isNull(pattern)) {
          return null
        }
        const [text, patternText] = [toText(value), toText(pattern)]
        return text !== undefined && patternText !== undefined && matchesLikePattern(text, patternText)
      },
    },
  ],
  [
    FilterOperatorEnum.Not,
    {
      operands: [1, 1],
      evaluate: ([value]) => {
        const truth = toTruth(value)
        return truth === null ? null : !truth
      },
    },
  ],
  [
    FilterOperatorEnum.Between,
    {
      operands: [3, 3],
      evaluate: ([value, low, high]) =>
        isNull(value) || isNull(low) || isNull(high)
          ? null
          : isTrueFor(compareValues(value, low), order => order >= 0) &&
            isTrueFor(compareValues(value, high), order => order <= 0),
    },
  ],
  [
    FilterOperatorEnum.InList,
    {
      operands: [2, Infinity],
      evaluate: ([value, ...list]) =>
        isNull(value) ? null : list.some(element => !isNull(element) && areEqual(value, element)),
    },
  ],
  [
    FilterOperatorEnum.And,
    {
      operands: [2, 2],
      evaluate: values => {
        const truths = values.map(toTruth)
        return truths.includes(false) ? false : truths.includes(null) ? null : true
      },
    },
  ],
  [
    FilterOperatorEnum.Or,
    {
      operands: [2, 2],
      evaluate: values => {
        const truths = values.map(toTruth)
        return truths.includes(true) ? true : truths.includes(null) ? null : false
      },
    },
  ],
  [
    FilterOperatorEnum.OfType,
    {
      operands: [1, 1],
      evaluate: ([{ value }], event, addressSpace) => {
        const typeId = value instanceof ExpandedNodeId ? value.nodeId : value
        return typeId instanceof NodeId && addressSpace.isSameOrSubtypeOf(event.eventType, typeId)
      },
    },
  ],
  [FilterOperatorEnum.BitwiseAnd, combineBits((left, right) => left & right)],
  [FilterOperatorEnum.BitwiseOr, combineBits((left, right) => left | right)],
])

/**
 * Checks the where clause of an EventFilter.
 *
 * @returns The results for the client, and the predicate unless the clause is invalid
 * @see OPC UA Part 4 §7.7 and §7.22.3
 */
export function compileWhereClause(
  addressSpace: IAddressSpace,
  whereClause: ContentFilter | undefined,
): { result: ContentFilterResult; predicate?: EventPredicate } {
  const elements = whereClause?.elements ?? []
  const compiled = elements.map((element, index) => compileElement(addressSpace, element, index, elements.length))

  const result = new ContentFilterResult()
  result.elementResults = compiled.map(({ result: elementResult }) => elementResult)
  result.elementDiagnosticInfos = []

  const valid = compiled.map(({ element }) => element).filter(element => element !== undefined)
  if (valid.length < compiled.length) {
    return { result }
  }
  return { result, predicate: event => valid.length === 0 || evaluate(valid, event, addressSpace) }
}

/** Evaluates all elements from the last to the first, because operands only refer to later elements. */
function evaluate(elements: readonly CompiledElement[], event: ServerEvent, addressSpace: IAddressSpace): boolean {
  const values = new Array<Variant>(elements.length)
  for (let index = elements.length - 1; index >= 0; index--) {
    const { operator, operands } = elements[index]
    const value = operator.evaluate(
      operands.map(read => read(event, values)),
      event,
      addressSpace,
    )
    values[index] = value instanceof Variant ? value : Variant.newFrom(value)
  }
  return toTruth(values[0]) === true
}

function compileElement(
  addressSpace: IAddressSpace,
  element: ContentFilterElement,
  index: number,
  elementCount: number,
): { result: ContentFilterElementResult; element?: CompiledElement } {
  const result = new ContentFilterElementResult()
  result.statusCode = StatusCode.Good
  result.operandStatusCodes = []
  result.operandDiagnosticInfos = []

  const operator = OPERATORS.get(element.filterOperator)
  if (operator === undefined) {
    result.statusCode =
      FilterOperatorEnum[element.filterOperator] === undefined
        ? StatusCode.BadFilterOperatorInvalid
        : StatusCode.BadFilterOperatorUnsupported
    return { result }
  }
  const operands = (element.filterOperands ?? []).map(operand =>
    compileOperand(addressSpace, operand, index, elementCount),
  )
  if (operands.length < operator.operands[0] || operands.length > operator.operands[1]) {
    result.statusCode = StatusCode.BadFilterOperandCountMismatch
    return { result }
  }
  const valid = operands.filter(operand => typeof operand === 'function')
  if (valid.length < operands.length) {
    result.statusCode = StatusCode.BadFilterOperandInvalid
    result.operandStatusCodes = operands.map(operand => (typeof operand === 'function' ? StatusCode.Good : operand))
    return { result }
  }
  return { result, element: { operator, operands: valid } }
}

function compileOperand(
  addressSpace: IAddressSpace,
  { data }: ExtensionObject,
  index: number,
  elementCount: number,
): OperandReader | StatusCode {
  if (data instanceof LiteralOperand) {
    const value = data.value ?? Variant.newNull()
    return () => value
  }
  if (data instanceof SimpleAttributeOperand) {
    return compileEventField(addressSpace, data)
  }
  if (data instanceof ElementOperand) {
    const target = data.index
    // Only later elements, so that no element can depend on itself.
    return target > index && target < elementCount
      ? (_, elements) => elements[target]
      : StatusCode.BadFilterElementInvalid
  }
  // An AttributeOperand is not allowed in an EventFilter.
  return StatusCode.BadFilterOperandInvalid
}

function isTrueFor(order: number | undefined, isMatch: (order: number) => boolean): boolean {
  return order !== undefined && isMatch(order)
}

function toTruth({ value }: Variant): Truth {
  return typeof value === 'boolean' ? value : null
}
