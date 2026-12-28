import { describe, expect, it, vi } from 'vitest'
import {
  BuiltInType,
  CallMethodRequest,
  CallRequest,
  CallResponse,
  ExtensionObject,
  LocalizedText,
  NodeId,
  RequestHeader,
  ServiceFault,
  StatusCode,
  Variant,
  uaByte,
  uaDouble,
  uaInt32,
  uaUint32,
} from 'opcjs-base'
import type { Argument, CallMethodResult } from 'opcjs-base'

import { AddressSpace } from '../src/addressSpace/addressSpace.js'
import { AttributeId } from '../src/addressSpace/node.js'
import { DataTypeIds, ObjectTypeIds, ReferenceTypeIds } from '../src/addressSpace/wellKnownIds.js'
import { MethodError } from '../src/methods/methodError.js'
import type { MethodArgument, MethodImplementation } from '../src/methods/methodImplementation.js'
import { MethodService } from '../src/services/methodService.js'
import type { Session } from '../src/sessions/session.js'

const ns0 = (id: number): NodeId => NodeId.newNumeric(0, id)
const id = (name: string): NodeId => NodeId.newString(1, name)
const argument = (name: string, dataType: keyof typeof DataTypeIds, valueRank = -1): MethodArgument => ({
  name,
  dataType: ns0(DataTypeIds[dataType]),
  valueRank,
})
const session = { userName: 'operator' } as Session
const objectId = id('Machine')
const methodId = id('Machine.Run')

function makeAddressSpace(implementation?: MethodImplementation, isExecutable = true): AddressSpace {
  const addressSpace = new AddressSpace()
  addressSpace.addObject(objectId, 'Machine')
  addressSpace.addMethod(methodId, 'Run', isExecutable)
  addressSpace.addReference(objectId, ns0(ReferenceTypeIds.HasComponent), methodId)
  if (implementation) {
    addressSpace.implementMethod(methodId, implementation)
  }
  return addressSpace
}

function makeRequest(calls: [NodeId, NodeId, Variant[]?][]): CallRequest {
  const request = new CallRequest()
  request.requestHeader = new RequestHeader()
  request.requestHeader.requestHandle = 5
  request.methodsToCall = calls.map(([object, method, inputs = []]) => {
    const call = new CallMethodRequest()
    call.objectId = object
    call.methodId = method
    call.inputArguments = inputs
    return call
  })
  return request
}

async function call(
  addressSpace: AddressSpace,
  inputs: Variant[] = [],
  object = objectId,
  method = methodId,
): Promise<CallMethodResult> {
  const response = await new MethodService(addressSpace).call(makeRequest([[object, method, inputs]]), session)
  expect(response).toBeInstanceOf(CallResponse)
  return (response as CallResponse).results[0]
}

describe('the Call service', () => {
  it('passes the arguments, the object and the session to the method and returns its results', async () => {
    const execute = vi.fn(async ([a, b]: readonly Variant[]) => [
      Variant.newFrom(uaInt32((a.value as number) + (b.value as number))),
    ])
    const result = await call(
      makeAddressSpace({
        inputArguments: [argument('a', 'Int32'), argument('b', 'Int32')],
        outputArguments: [argument('sum', 'Int32')],
        execute,
      }),
      [Variant.newFrom(uaInt32(2)), Variant.newFrom(uaInt32(3))],
    )

    expect(result).toMatchObject({ statusCode: StatusCode.Good, inputArgumentResults: [] })
    expect(result.outputArguments).toEqual([Variant.newFrom(uaInt32(5))])
    expect(execute.mock.calls[0]).toHaveLength(2)
    expect((execute.mock.calls[0] as unknown[])[1]).toEqual({ session, objectId })
  })

  it('returns one result per method in the order of the request', async () => {
    const addressSpace = makeAddressSpace({ execute: () => undefined })
    const response = await new MethodService(addressSpace).call(
      makeRequest([[objectId, methodId], [id('Unknown'), methodId], [objectId, methodId]]),
      session,
    )

    expect((response as CallResponse).responseHeader.requestHandle).toBe(5)
    expect((response as CallResponse).results.map(({ statusCode }) => statusCode)).toEqual([
      StatusCode.Good,
      StatusCode.BadNodeIdUnknown,
      StatusCode.Good,
    ])
  })

  it.each([
    [0, StatusCode.BadNothingToDo],
    [1001, StatusCode.BadTooManyOperations],
  ])('refuses a request with %i methods', async (count, statusCode) => {
    const calls = Array.from({ length: count }, (): [NodeId, NodeId] => [objectId, methodId])
    const response = await new MethodService(makeAddressSpace()).call(makeRequest(calls), session)

    expect(response).toBeInstanceOf(ServiceFault)
    expect(response.responseHeader.serviceResult).toBe(statusCode)
  })

  it('refuses unknown nodes, other nodes than objects, and methods of other objects', async () => {
    const addressSpace = makeAddressSpace({ execute: () => [] })
    const variableId = id('Variable')
    addressSpace.addVariable(variableId, 'Variable', ns0(DataTypeIds.Int32), Variant.newFrom(uaInt32(1)))
    addressSpace.addObject(id('Other'), 'Other')

    expect((await call(addressSpace, [], variableId)).statusCode).toBe(StatusCode.BadNodeIdInvalid)
    expect((await call(addressSpace, [], id('Other'))).statusCode).toBe(StatusCode.BadMethodInvalid)
    expect((await call(addressSpace, [], objectId, id('Unknown'))).statusCode).toBe(StatusCode.BadMethodInvalid)
    expect((await call(addressSpace, [], objectId, variableId)).statusCode).toBe(StatusCode.BadMethodInvalid)
  })

  it('refuses methods that are not executable or not implemented', async () => {
    const execute = vi.fn(() => [])

    expect((await call(makeAddressSpace({ execute }, false))).statusCode).toBe(StatusCode.BadNotExecutable)
    expect((await call(makeAddressSpace())).statusCode).toBe(StatusCode.BadNotSupported)
    expect(execute).not.toHaveBeenCalled()
  })

  it('finds a method in a supertype of the type of the object, and prefers the one of the object', async () => {
    const executed: string[] = []
    const addressSpace = makeAddressSpace({ execute: () => void executed.push('object') })
    const [baseType, type, typeMethod] = [id('BaseType'), id('Type'), id('BaseType.Run')]
    addressSpace.addObjectType(baseType, 'BaseType')
    addressSpace.addObjectType(type, 'Type')
    addressSpace.addReference(baseType, ns0(ReferenceTypeIds.HasSubtype), type)
    addressSpace.addMethod(typeMethod, 'Run')
    addressSpace.addReference(baseType, ns0(ReferenceTypeIds.HasComponent), typeMethod)
    addressSpace.implementMethod(typeMethod, { execute: () => void executed.push('type') })
    addressSpace.addObject(id('Other'), 'Other')
    for (const object of [objectId, id('Other')]) {
      addressSpace.addReference(object, ns0(ReferenceTypeIds.HasTypeDefinition), type)
    }

    await call(addressSpace, [], id('Other'), typeMethod)
    await call(addressSpace, [], objectId, typeMethod)
    await call(addressSpace, [], type, typeMethod)
    expect(executed).toEqual(['type', 'object', 'type'])
  })
})

describe('input arguments', () => {
  const run = async (definition: MethodArgument, value: Variant) => {
    const execute = vi.fn<(inputs: readonly Variant[]) => void>()
    const result = await call(makeAddressSpace({ inputArguments: [definition], execute }), [value])
    return { result, received: execute.mock.calls[0]?.[0][0] }
  }

  it('are refused if there are too few or too many', async () => {
    const addressSpace = makeAddressSpace({ inputArguments: [argument('a', 'Int32')], execute: () => [] })
    const value = Variant.newFrom(uaInt32(1))

    expect((await call(addressSpace, [])).statusCode).toBe(StatusCode.BadArgumentsMissing)
    expect((await call(addressSpace, [value, value])).statusCode).toBe(StatusCode.BadTooManyArguments)
  })

  it('are refused with a result for each of them if a type does not match', async () => {
    const execute = vi.fn(() => [])
    const result = await call(
      makeAddressSpace({ inputArguments: [argument('a', 'Int32'), argument('b', 'String')], execute }),
      [Variant.newFrom(uaInt32(1)), Variant.newFrom(uaInt32(1))],
    )

    expect(result.statusCode).toBe(StatusCode.BadInvalidArgument)
    expect(result.inputArgumentResults).toEqual([StatusCode.Good, StatusCode.BadTypeMismatch])
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['a number', argument('x', 'Number'), Variant.newFrom(uaDouble(1))],
    ['a subtype of UInt32', argument('x', 'IntegerId'), Variant.newFrom(uaUint32(1))],
    ['an enumeration', argument('x', 'Enumeration'), Variant.newFrom(uaInt32(1))],
    ['any type', argument('x', 'BaseDataType'), Variant.newFrom('text')],
    ['an array', argument('x', 'Double', 1), Variant.newFrom([uaDouble(1)])],
    ['an array of any rank', argument('x', 'Double', -2), Variant.newFrom([uaDouble(1)])],
    ['null for a String', argument('x', 'String'), Variant.newNull()],
  ])('can be %s', async (_, definition, value) => {
    const { result, received } = await run(definition, value)

    expect(result.statusCode).toBe(StatusCode.Good)
    expect(received).toBe(value)
  })

  it.each([
    ['an array for a scalar', argument('x', 'Double'), Variant.newFrom([uaDouble(1)])],
    ['a scalar for an array', argument('x', 'Double', 1), Variant.newFrom(uaDouble(1))],
    ['a matrix for an array', argument('x', 'Double', 1), new Variant(BuiltInType.Double, [1, 2], [1, 2])],
    ['a Double for an integer', argument('x', 'Integer'), Variant.newFrom(uaDouble(1))],
    ['null for a number', argument('x', 'Int32'), Variant.newNull()],
    ['another structure', argument('x', 'Argument'), Variant.newFrom(ExtensionObject.newBinary(new RequestHeader()))],
  ])('cannot be %s', async (_, definition, value) => {
    expect((await run(definition, value)).result.statusCode).toBe(StatusCode.BadInvalidArgument)
  })

  it('can be a ByteString if an array of Byte is expected (§5.12.2.4)', async () => {
    const { received } = await run(argument('x', 'Byte', 1), Variant.newFrom(new Uint8Array([1, 2])))

    expect(received).toEqual(Variant.newFrom([uaByte(1), uaByte(2)]))
  })
})

describe('a failed method', () => {
  const fail = (error: unknown, outputArguments: MethodArgument[] = []) =>
    call(
      makeAddressSpace({
        inputArguments: [argument('a', 'Int32')],
        outputArguments,
        execute: () => {
          throw error
        },
      }),
      [Variant.newFrom(uaInt32(1))],
    )

  it('returns the StatusCode of a MethodError and its results for the arguments', async () => {
    const result = await fail(
      new MethodError('too large', StatusCode.BadInvalidArgument, { inputArgumentResults: [StatusCode.BadOutOfRange] }),
    )

    expect(result).toMatchObject({
      statusCode: StatusCode.BadInvalidArgument,
      inputArgumentResults: [StatusCode.BadOutOfRange],
      outputArguments: [],
    })
  })

  it('only returns output arguments if the StatusCode is Uncertain', async () => {
    const outputArguments = [Variant.newFrom('code 7')]
    const definition = [argument('reason', 'String')]

    const uncertain = await fail(new MethodError('x', StatusCode.Uncertain, { outputArguments }), definition)
    expect(uncertain).toMatchObject({ statusCode: StatusCode.Uncertain, outputArguments })
    const bad = await fail(new MethodError('x', StatusCode.BadDeviceFailure, { outputArguments }), definition)
    expect(bad).toMatchObject({ statusCode: StatusCode.BadDeviceFailure, outputArguments: [] })
  })

  it('does not tell the client about an unexpected error', async () => {
    expect((await fail(new Error('secret'))).statusCode).toBe(StatusCode.BadInternalError)
  })

  it('is one that returns other output arguments than defined', async () => {
    const run = (outputs: Variant[]) =>
      call(makeAddressSpace({ outputArguments: [argument('x', 'String')], execute: () => outputs }))

    expect((await run([])).statusCode).toBe(StatusCode.BadInternalError)
    expect(await run([Variant.newFrom(uaInt32(1))])).toMatchObject({
      statusCode: StatusCode.BadInternalError,
      outputArguments: [],
    })
  })

  it('cannot have a Good StatusCode', () => {
    expect(() => new MethodError('x', StatusCode.Good)).toThrow(RangeError)
  })
})

describe('AddressSpace.implementMethod', () => {
  it('describes the arguments in Properties', () => {
    const addressSpace = makeAddressSpace({
      inputArguments: [{ ...argument('values', 'Double', 1), description: 'What to add' }],
      execute: () => [],
    })
    const property = addressSpace.getNode(id('Machine.Run.InputArguments'))
    const [value] = property?.read(AttributeId.Value).value?.value as ExtensionObject[]

    expect(property?.browseName).toMatchObject({ namespaceIndex: 0, name: 'InputArguments' })
    expect(value.data as Argument).toMatchObject({
      name: 'values',
      dataType: ns0(DataTypeIds.Double),
      valueRank: 1,
      arrayDimensions: [0],
      description: new LocalizedText(undefined, 'What to add'),
    })
    expect(addressSpace.getNode(id('Machine.Run.OutputArguments'))).toBeUndefined()
  })

  it('refuses unknown data types, other nodes than methods, and a second implementation', () => {
    const execute = () => []
    const addressSpace = makeAddressSpace()

    expect(() =>
      addressSpace.implementMethod(methodId, { inputArguments: [{ name: 'x', dataType: id('?') }], execute }),
    ).toThrow('Unknown DataType')
    expect(() => addressSpace.implementMethod(objectId, { execute })).toThrow('not a Method')
    addressSpace.implementMethod(methodId, { execute })
    expect(() => addressSpace.implementMethod(methodId, { execute })).toThrow('already implemented')
    expect(() => addressSpace.addEventType(id('T'), 'T', ns0(ObjectTypeIds.FolderType))).toThrow('not a type of Event')
  })
})
