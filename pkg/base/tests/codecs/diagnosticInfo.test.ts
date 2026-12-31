/** Binary encoding of a DiagnosticInfo (OPC 10000-6 §5.2.2.12). */
import { expect, it } from 'vitest'

import { BinaryReader } from '../../src/codecs/binary/binaryReader'
import { BinaryWriter } from '../../src/codecs/binary/binaryWriter'
import { DiagnosticInfo } from '../../src/types/diagnosticInfo'
import { StatusCode } from '../../src/types/statusCode'

// Written by hand from the table of the specification: a round trip does not notice swapped fields.
const encoded = Uint8Array.from([
  0x7f,
  1, 0, 0, 0, // SymbolicId
  2, 0, 0, 0, // NamespaceUri
  3, 0, 0, 0, // Locale
  4, 0, 0, 0, // LocalizedText
  2, 0, 0, 0, 0x68, 0x69, // AdditionalInfo
  0, 0, 0x0a, 0x80, // InnerStatusCode
  0x04, 5, 0, 0, 0, // InnerDiagnosticInfo with a LocalizedText
])
const info = new DiagnosticInfo({
  symbolicId: 1,
  namespaceUri: 2,
  locale: 3,
  localizedText: 4,
  additionalInfo: 'hi',
  innerStatusCode: StatusCode.BadTimeout,
  innerDiagnosticInfo: new DiagnosticInfo({ localizedText: 5 }),
})

it('writes the fields in the order of the specification', () => {
  const writer = new BinaryWriter()
  writer.writeDiagnosticInfo(info)
  expect(Array.from(writer.getData())).toEqual(Array.from(encoded))
})

it('reads the fields in the order of the specification', () => {
  expect(new BinaryReader(encoded).readDiagnosticInfo()).toEqual(info)
})
