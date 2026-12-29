import { describe, it, expect } from 'vitest'

import {
  BuiltInType,
  ChannelSecurity,
  DataValue,
  DiagnosticInfo,
  MonitoringModeEnum,
  NodeId,
  ReadRequest,
  ReadValueId,
  StatusCode,
  TimestampsToReturnEnum,
  Variant,
  WriteRequest,
  WriteValue,
  uaInt32,
} from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AccessLevelFlags, AttributeId } from '../src/addressSpace/node.js'
import { AttributeService } from '../src/services/attributeService.js'
import type { Session } from '../src/sessions/session.js'
import { MonitoredItem } from '../src/subscription/monitoredItem.js'

const session: Session = {
  sessionId: new NodeId(0, 1),
  authenticationToken: new NodeId(0, 2),
  clientNonce: new Uint8Array(0),
  serverNonce: new Uint8Array(32),
  clientApplicationUri: '',
  security: ChannelSecurity.none,
  revisedTimeoutMs: 60_000,
  boundChannelId: 1,
  isActivated: true,
  createdAt: new Date(),
  lastActivityAt: new Date(),
  continuationPoints: new Map(),
  registeredNodes: new Set<string>(),
  roles: [],
}

const baseDataTypeId = NodeId.newNumeric(0, 24)
const variableId = NodeId.newNumeric(1, 100)
const otherVariableId = NodeId.newNumeric(1, 101)
const diagnosticInfo = Variant.newFrom(new DiagnosticInfo({ symbolicId: 1, additionalInfo: 'info' }))

/** Every way a DiagnosticInfo can get into a Variant. */
const refusedValues: [string, Variant][] = [
  ['a scalar', diagnosticInfo],
  ['an array', Variant.newFrom([new DiagnosticInfo({ symbolicId: 1 })])],
  ['an array of Variants', new Variant(BuiltInType.Variant, [Variant.newFrom('text'), diagnosticInfo])],
  ['a DataValue', Variant.newFrom(new DataValue(diagnosticInfo))],
  ['an array of DataValues', Variant.newFrom([new DataValue(Variant.newFrom('text')), new DataValue(diagnosticInfo)])],
]

function makeAddressSpace(value: Variant): AddressSpace {
  const addressSpace = new AddressSpace()
  const accessLevel = AccessLevelFlags.CurrentRead | AccessLevelFlags.CurrentWrite
  addressSpace.addVariable(variableId, 'Variable', baseDataTypeId, value, -1, undefined, accessLevel)
  addressSpace.addVariable(otherVariableId, 'Other', baseDataTypeId, Variant.newFrom(uaInt32(42)))
  return addressSpace
}

function read(addressSpace: AddressSpace, nodeIds: NodeId[]): DataValue[] {
  const request = new ReadRequest()
  request.maxAge = 0
  request.timestampsToReturn = TimestampsToReturnEnum.Neither
  request.nodesToRead = nodeIds.map(nodeId => {
    const item = new ReadValueId()
    item.nodeId = nodeId
    item.attributeId = AttributeId.Value
    return item
  })
  return new AttributeService(addressSpace).read(request, session).results
}

function write(addressSpace: AddressSpace, value: Variant): StatusCode {
  const item = new WriteValue()
  item.nodeId = variableId
  item.attributeId = AttributeId.Value
  item.indexRange = null
  item.value = new DataValue(value)
  const request = new WriteRequest()
  request.nodesToWrite = [item]
  return new AttributeService(addressSpace).write(request, session).results[0]
}

// A Variant must not contain a DiagnosticInfo (OPC 10000-6 §5.1.9). Clients fail to decode the whole response.
describe('a DiagnosticInfo in a Variant', () => {
  it.each(refusedValues)('is not returned by Read: %s', (_, value) => {
    const [refused, other] = read(makeAddressSpace(value), [variableId, otherVariableId])

    expect(refused.statusCode).toBe(StatusCode.BadEncodingError)
    expect(refused.value).toBeUndefined()
    expect(other.statusCode).toBe(StatusCode.Good)
    expect(other.value?.value).toBe(42)
  })

  it.each(refusedValues)('is not reported to a subscription: %s', (_, value) => {
    const addressSpace = makeAddressSpace(value)
    const item = new MonitoredItem(
      1,
      {
        nodeId: variableId,
        attributeId: AttributeId.Value,
        clientHandle: 7,
        samplingInterval: 100,
        queueSize: 10,
        discardOldest: true,
        timestampsToReturn: TimestampsToReturnEnum.Both,
        monitoringMode: MonitoringModeEnum.Reporting,
      },
      addressSpace,
    )

    item.sample()
    item.sample()

    const notifications = item.takeNotifications(Infinity)
    expect(notifications).toHaveLength(1)
    expect(notifications[0].value.statusCode).toBe(StatusCode.BadEncodingError)
    expect(notifications[0].value.value).toBeUndefined()
  })

  it.each(refusedValues)('is refused by Write: %s', (_, value) => {
    const addressSpace = makeAddressSpace(Variant.newFrom('initial'))

    expect(write(addressSpace, value)).toBe(StatusCode.BadTypeMismatch)
    expect(addressSpace.read(variableId, AttributeId.Value).value?.value).toBe('initial')
  })

  it('does not affect Variants and DataValues without one', () => {
    const variants = new Variant(BuiltInType.Variant, [Variant.newFrom('text'), Variant.newFrom(uaInt32(1))])
    const dataValue = Variant.newFrom(new DataValue(Variant.newFrom('text')))

    expect(read(makeAddressSpace(variants), [variableId])[0].value).toBe(variants)
    expect(read(makeAddressSpace(dataValue), [variableId])[0].value).toBe(dataValue)
  })
})
