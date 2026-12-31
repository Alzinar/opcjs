import {
  DataChangeFilter,
  DataChangeTriggerEnum,
  DeadbandTypeEnum,
  ExtensionObject,
  NodeId,
  Range,
  StatusCode,
} from 'opcjs-base'
import type { BuiltInType, DataValue, Variant } from 'opcjs-base'

import { findBuiltInTypes, isNumericType } from '../addressSpace/dataTypes.js'
import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { AttributeId } from '../addressSpace/node.js'
import { ReferenceTypeIds } from '../addressSpace/wellKnownIds.js'

const HAS_PROPERTY = NodeId.newNumeric(0, ReferenceTypeIds.HasProperty).toString()

/** Returns the largest change of a number that is not reported, or undefined if every change is. */
type Deadband = () => number | undefined

/** Decides whether a sampled value has to be reported, as requested by the DataChangeFilter of a client. */
export class DataChangeDetector {
  /** Reports every change of the value or its status, which is the default without a filter. */
  static readonly default = new DataChangeDetector(DataChangeTriggerEnum.StatusValue, () => undefined)

  private constructor(
    private readonly trigger: DataChangeTriggerEnum,
    private readonly getDeadband: Deadband,
  ) {}

  /**
   * Checks the filter of a client.
   *
   * @param nodeId - The monitored Node
   * @param attributeId - The monitored Attribute
   * @returns The detector, or the StatusCode that tells the client why the filter is refused
   * @see OPC UA Part 4 §7.22.2 and Part 8 §7.2
   */
  static create(
    addressSpace: IAddressSpace,
    nodeId: NodeId,
    attributeId: number,
    { trigger, deadbandType, deadbandValue }: DataChangeFilter,
  ): DataChangeDetector | StatusCode {
    if (attributeId !== AttributeId.Value) {
      return StatusCode.BadFilterNotAllowed
    }
    if (DataChangeTriggerEnum[trigger] === undefined) {
      return StatusCode.BadMonitoredItemFilterInvalid
    }
    // The deadband only applies if the trigger includes changes of the value.
    if (trigger === DataChangeTriggerEnum.Status || deadbandType === DeadbandTypeEnum.None) {
      return new DataChangeDetector(trigger, () => undefined)
    }

    const isPercent = deadbandType === DeadbandTypeEnum.Percent
    if (!isPercent && deadbandType !== DeadbandTypeEnum.Absolute) {
      return StatusCode.BadDeadbandFilterInvalid
    }
    // Written this way to refuse NaN as well.
    if (!(deadbandValue >= 0 && deadbandValue <= (isPercent ? 100 : Infinity))) {
      return StatusCode.BadDeadbandFilterInvalid
    }
    const dataType = addressSpace.read(nodeId, AttributeId.DataType)
    if (dataType.statusCode === StatusCode.BadNodeIdUnknown) {
      return StatusCode.BadNodeIdUnknown
    }
    if (!(dataType.value?.value instanceof NodeId) || !isNumeric(addressSpace, dataType.value.value)) {
      return StatusCode.BadFilterNotAllowed
    }
    if (!isPercent) {
      return new DataChangeDetector(trigger, () => deadbandValue)
    }
    if (findEuRange(addressSpace, nodeId) === undefined) {
      return StatusCode.BadMonitoredItemFilterUnsupported
    }
    // Reads the range every time, because it can change.
    return new DataChangeDetector(trigger, () => {
      const range = findEuRange(addressSpace, nodeId)
      return range && (deadbandValue / 100) * (range.high - range.low)
    })
  }

  /**
   * Whether `next` has to be reported.
   *
   * @param previous - The last reported value; undefined if there is none
   */
  hasChanged(previous: DataValue | undefined, next: DataValue): boolean {
    if (
      previous === undefined ||
      (previous.statusCode ?? StatusCode.Good) !== (next.statusCode ?? StatusCode.Good)
    ) {
      return true
    }
    if (this.trigger === DataChangeTriggerEnum.Status) {
      return false
    }
    if (
      this.trigger === DataChangeTriggerEnum.StatusValueTimestamp &&
      previous.sourceTimestamp?.getTime() !== next.sourceTimestamp?.getTime()
    ) {
      return true
    }
    if (previous.value === undefined || next.value === undefined) {
      return previous.value !== next.value
    }
    const deadband = this.getDeadband()
    return deadband === undefined
      ? !previous.value.equals(next.value)
      : exceedsDeadband(previous.value, next.value, deadband)
  }
}

function isNumeric(addressSpace: IAddressSpace, dataType: NodeId): boolean {
  const types: readonly BuiltInType[] | 'any' | undefined = findBuiltInTypes(addressSpace, dataType)
  return types !== undefined && types !== 'any' && types.every(isNumericType)
}

function exceedsDeadband(previous: Variant, next: Variant, deadband: number): boolean {
  if (
    previous.type !== next.type ||
    previous.isArray() !== next.isArray() ||
    previous.arrayDimensions?.join() !== next.arrayDimensions?.join()
  ) {
    return true
  }
  const [previousElements, nextElements] = [getElements(previous), getElements(next)]
  return (
    previousElements.length !== nextElements.length ||
    nextElements.some((element, index) => isLargerChange(previousElements[index], element, deadband))
  )
}

function getElements({ value }: Variant): unknown[] {
  return Array.isArray(value) ? value.flat() : [value]
}

function isLargerChange(previous: unknown, next: unknown, deadband: number): boolean {
  if (Object.is(previous, next)) {
    return false
  }
  // Subtracts 64 bit integers before the conversion, which is not exact for large ones.
  const difference =
    typeof previous === 'bigint' && typeof next === 'bigint'
      ? Number(next - previous)
      : Number(next) - Number(previous)
  // Written this way to report a change from or to NaN as well.
  return !(Math.abs(difference) <= deadband)
}

/** Returns the EURange Property of a Variable (OPC UA Part 8 §5.3.2). */
function findEuRange(addressSpace: IAddressSpace, nodeId: NodeId): Range | undefined {
  for (const { isForward, referenceTypeId, targetNodeId } of addressSpace.getNode(nodeId)?.getReferences() ?? []) {
    if (isForward && referenceTypeId.toString() === HAS_PROPERTY) {
      const property = addressSpace.getNode(targetNodeId)
      const value = property?.browseName.name === 'EURange' ? property.read(AttributeId.Value).value?.value : undefined
      if (value instanceof ExtensionObject && value.data instanceof Range) {
        return value.data
      }
    }
  }
  return undefined
}
