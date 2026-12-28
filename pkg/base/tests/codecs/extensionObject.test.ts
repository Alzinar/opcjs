/** Binary encoding of ExtensionObjects (OPC 10000-6 §5.2.2.15). */
import { describe, expect, it } from 'vitest'

import { BinaryReader } from '../../src/codecs/binary/binaryReader'
import { BinaryWriter } from '../../src/codecs/binary/binaryWriter'
import { Decoder } from '../../src/codecs/decoder'
import { Encoder } from '../../src/codecs/encoder'
import { registerBinaryDecoders, registerTypeDecoders } from '../../src/schema/decoderRegistrations'
import { registerEncoders } from '../../src/schema/encoderRegistrations'
import { AnonymousIdentityToken } from '../../src/schema/types'
import { ExtensionObject } from '../../src/types/extensionObject'
import { ExtensionObjectEncoding } from '../../src/types/extensionObjectEncoding'
import { NodeId } from '../../src/types/nodeId'
import { Variant } from '../../src/types/variant'

const MARKER = 0x12345678
const ANONYMOUS_TOKEN = new NodeId(0, 321)
const RANGE = new NodeId(0, 886)

const encoder = new Encoder()
encoder.registerWriterFactory('binary', () => new BinaryWriter())
registerEncoders(encoder)

function createDecoder(): Decoder {
  const decoder = new Decoder()
  decoder.registerReaderFactory('binary', (data) => new BinaryReader(data as Uint8Array))
  registerTypeDecoders(decoder)
  registerBinaryDecoders(decoder)
  return decoder
}

/** Encodes an ExtensionObject field by field, followed by a marker. */
function encodeFields(typeId: NodeId, encoding: number, body?: Uint8Array | null): BinaryReader {
  const writer = new BinaryWriter()
  writer.writeNodeId(typeId)
  writer.writeByte(encoding)
  if (body !== undefined) writer.writeByteString(body)
  writer.writeUInt32(MARKER)
  return new BinaryReader(writer.getData())
}

function encodeBody(value: Parameters<Encoder['encodeWithoutId']>[0]): Uint8Array {
  return encoder.encodeWithoutId(value, 'binary') as Uint8Array
}

const anonymousToken = new AnonymousIdentityToken()
anonymousToken.policyId = 'anonymous'

describe('an ExtensionObject of an unknown type', () => {
  it.each<[string, NodeId]>([
    ['numeric id', new NodeId(0, 999_999)],
    ['string id', new NodeId(3, 'Custom')],
    // Only the ids of namespace 0 are defined by the specification.
    ['id of a known type in another namespace', new NodeId(3, 321)],
  ])('is kept as opaque body and does not affect what follows (%s)', (_name, typeId) => {
    const body = new Uint8Array([1, 2, 3])
    const reader = encodeFields(typeId, ExtensionObjectEncoding.Binary, body)

    const value = reader.readExtensionObject(createDecoder())

    expect(value.typeId).toEqual(typeId)
    expect(value.data).toBeUndefined()
    expect(value.body).toEqual(body)
    expect(reader.readUInt32()).toBe(MARKER)
  })

  it('may have an XML body', () => {
    const body = new TextEncoder().encode('<Custom/>')
    const reader = encodeFields(new NodeId(3, 1), ExtensionObjectEncoding.Xml, body)

    const value = reader.readExtensionObject(createDecoder())

    expect(value.data).toBeUndefined()
    expect(value.body).toBe('<Custom/>')
    expect(reader.readUInt32()).toBe(MARKER)
  })

  it.each([
    [ExtensionObjectEncoding.Binary, new Uint8Array([1, 2, 3])],
    [ExtensionObjectEncoding.Binary, new Uint8Array(0)],
    [ExtensionObjectEncoding.Binary, null],
    [ExtensionObjectEncoding.Xml, '<Custom/>'],
    [ExtensionObjectEncoding.Xml, null],
  ])('is encoded unchanged (encoding %i)', (encoding, body) => {
    const value = new ExtensionObject(new NodeId(3, 1), encoding, undefined, body)
    const writer = new BinaryWriter()
    writer.writeVariant(Variant.newFrom(value), encoder)

    const decoded = new BinaryReader(writer.getData()).readVariant(createDecoder())

    expect(decoded.value).toEqual(value)
  })

  it('does not keep the received message in memory', () => {
    const reader = encodeFields(new NodeId(3, 1), ExtensionObjectEncoding.Binary, new Uint8Array([1]))

    const { body } = reader.readExtensionObject(createDecoder())

    expect((body as Uint8Array).buffer.byteLength).toBe(1)
  })
})

describe('an ExtensionObject of a known type', () => {
  it('is decoded', () => {
    const reader = encodeFields(ANONYMOUS_TOKEN, ExtensionObjectEncoding.Binary, encodeBody(anonymousToken))

    const value = reader.readExtensionObject(createDecoder())

    expect(value.data).toEqual(anonymousToken)
    expect(value.body).toBeUndefined()
    expect(reader.readUInt32()).toBe(MARKER)
  })

  it.each<[string, Uint8Array | null]>([
    ['truncated', new Uint8Array([20, 0, 0, 0, 65])],
    ['empty', new Uint8Array(0)],
    ['null', null],
  ])('makes decoding fail if its body is malformed (%s)', (_name, body) => {
    const decoder = createDecoder()
    for (const typeId of [ANONYMOUS_TOKEN, RANGE]) {
      const reader = encodeFields(typeId, ExtensionObjectEncoding.Binary, body)
      expect(() => reader.readExtensionObject(decoder)).toThrow()
    }
  })

  it.each<[string, number, Uint8Array | null]>([
    ['truncated', ExtensionObjectEncoding.Binary, new Uint8Array([20, 0, 0, 0, 65])],
    ['null', ExtensionObjectEncoding.Binary, null],
    ['not XML', ExtensionObjectEncoding.Xml, new Uint8Array([60, 60])],
  ])('is kept as opaque body if its type allows malformed bodies (%s)', (_name, encoding, body) => {
    const decoder = createDecoder()
    decoder.allowMalformedBodies(new AnonymousIdentityToken().getTypeId())
    const reader = encodeFields(ANONYMOUS_TOKEN, encoding, body)

    const value = reader.readExtensionObject(decoder)

    expect(value.data).toBeUndefined()
    expect(value.body?.length).toBe(body?.length)
    expect(value.body).not.toBeUndefined()
    expect(reader.readUInt32()).toBe(MARKER)
    // Other types stay strict.
    expect(() => encodeFields(RANGE, encoding, body).readExtensionObject(decoder)).toThrow()
  })
})

describe('an ExtensionObject that cannot be skipped', () => {
  it.each<[string, NodeId]>([
    ['known', ANONYMOUS_TOKEN],
    ['unknown', new NodeId(3, 1)],
  ])('makes decoding fail (%s type)', (_name, typeId) => {
    const decoder = createDecoder()
    decoder.allowMalformedBodies(new AnonymousIdentityToken().getTypeId())

    expect(() => encodeFields(typeId, 3, new Uint8Array(1)).readExtensionObject(decoder)).toThrow('encoding')

    for (const length of [-2, 100, 0x7fffffff]) {
      const tooLong = new BinaryWriter()
      tooLong.writeNodeId(typeId)
      tooLong.writeByte(ExtensionObjectEncoding.Binary)
      tooLong.writeInt32(length)
      expect(() => new BinaryReader(tooLong.getData()).readExtensionObject(decoder)).toThrow()
    }
  })
})
