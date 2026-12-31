import { LocalizedText, NodeId, Variant, uaUint16 } from 'opcjs-base'

import { matchValueType } from '../addressSpace/dataTypes.js'
import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { AttributeId } from '../addressSpace/node.js'
import { ObjectIds, ObjectTypeIds } from '../addressSpace/wellKnownIds.js'
import type { ConditionState, EventDescription } from './eventDescription.js'
import { BASE_EVENT_TYPE, findEventFields } from './eventFields.js'

const EVENT_ID_LENGTH = 16
const SERVER = NodeId.newNumeric(0, ObjectIds.Server)
const CONDITION_TYPE = NodeId.newNumeric(0, ObjectTypeIds.ConditionType)
/** Class of those Conditions that are not assigned to a class (OPC UA Part 9 §5.9.2). */
const BASE_CONDITION_CLASS_TYPE = NodeId.newNumeric(0, 11163)

/** An Event as it is offered to the monitored items. */
export type ServerEvent = {
  readonly eventId: Uint8Array
  readonly eventType: NodeId
  readonly sourceNode: NodeId
  readonly condition?: ConditionState
  /** Values by the name of the field, see `EventDescription.fields`. */
  readonly fields: ReadonlyMap<string, Variant>
}

/**
 * Completes and checks an Event of the application.
 *
 * @throws If the Event does not match its type, so that mistakes are found where the Event is raised
 */
export function createServerEvent(addressSpace: IAddressSpace, description: EventDescription): ServerEvent {
  const { condition, eventType = BASE_EVENT_TYPE, message, severity, sourceNode = SERVER } = description
  if (addressSpace.getNode(eventType) === undefined || !addressSpace.isSameOrSubtypeOf(eventType, BASE_EVENT_TYPE)) {
    throw new Error(`${eventType.toString()} is not a type of Event. Add it with addEventType() first.`)
  }
  if (addressSpace.isSameOrSubtypeOf(eventType, CONDITION_TYPE) !== (condition !== undefined)) {
    throw new Error('An Event needs a condition if its type is derived from ConditionType, and only then')
  }
  if (!Number.isInteger(severity) || severity < 1 || severity > 1000) {
    throw new RangeError(`The severity of an Event has to be an integer from 1 to 1000, not ${severity}`)
  }

  const eventId = crypto.getRandomValues(new Uint8Array(EVENT_ID_LENGTH))
  const now = new Date()
  const fields = new Map<string, Variant>([
    ['EventId', Variant.newFrom(eventId)],
    ['EventType', Variant.newFrom(eventType)],
    ['SourceNode', Variant.newFrom(sourceNode)],
    ['SourceName', Variant.newFrom(description.sourceName ?? getDisplayName(addressSpace, sourceNode))],
    ['Time', Variant.newFrom(description.time ?? now)],
    ['ReceiveTime', Variant.newFrom(now)],
    ['Message', Variant.newFrom(typeof message === 'string' ? new LocalizedText(undefined, message) : message)],
    ['Severity', Variant.newFrom(uaUint16(severity))],
  ])
  if (condition !== undefined) {
    fields.set('ConditionName', Variant.newFrom(condition.conditionName))
    fields.set('BranchId', Variant.newFrom(condition.branchId ?? new NodeId()))
    fields.set('Retain', Variant.newFrom(condition.isRetained))
  }

  const definitions = findEventFields(addressSpace, eventType)
  for (const [name, value] of Object.entries(description.fields ?? {})) {
    if (fields.has(name)) {
      throw new Error(`The field "${name}" cannot be set in fields, because it has its own property or is set by the server`)
    }
    const definition = definitions.get(name)
    if (definition === undefined) {
      throw new Error(`Events of type ${eventType.toString()} have no field "${name}"`)
    }
    const matched = matchValueType(addressSpace, value, {
      dataType: definition.read(AttributeId.DataType).value?.value as NodeId,
      valueRank: definition.read(AttributeId.ValueRank).value?.value as number,
    })
    if (matched === undefined) {
      throw new TypeError(`The value of the field "${name}" does not have the type that ${eventType.toString()} defines`)
    }
    fields.set(name, matched)
  }
  if (condition !== undefined && !fields.has('ConditionClassId')) {
    fields.set('ConditionClassId', Variant.newFrom(BASE_CONDITION_CLASS_TYPE))
    fields.set('ConditionClassName', Variant.newFrom(new LocalizedText(undefined, 'BaseConditionClass')))
  }
  return { eventId, eventType, sourceNode, condition, fields }
}

function getDisplayName(addressSpace: IAddressSpace, nodeId: NodeId): string {
  return addressSpace.getNode(nodeId)?.displayName.text ?? nodeId.toString()
}
