/**
 * @fileoverview ExtensionObject binary decoder
 * @module codec/binary/typesComplex/extensionObject
 * @see OPC 10000-6 Section 5.2.2.15 - ExtensionObject
 */

import { CodecError } from '../../codecError.js';
import type { IReader } from '../../interfaces/iReader.js';
import type { IWriter } from '../../interfaces/iWriter.js';
import { ExtensionObject } from '../../../types/extensionObject.js';
import type { NodeId } from '../../../types/nodeId.js';
import { ExpandedNodeId } from '../../../types/expandedNodeId.js';
import { ExtensionObjectEncoding } from '../../../types/extensionObjectEncoding.js';
import type { IOpcType } from '../../../types/iOpcType.js';
import { Decoder } from '../../decoder.js';
import { Encoder } from '../../encoder.js';
import { BinaryReader } from '../binaryReader.js';
import { XmlReader } from '../../xml/xmlReader.js';
import { encodeNodeId } from './nodeId.js';
import { encodeExpandedNodeId } from './expandedNodeId.js';

/**
 * Decode an ExtensionObject with its TypeId and body.
 * @see OPC 10000-6 Section 5.2.2.15
 */
export function decodeExtensionObject(reader: IReader, decoder: Decoder): ExtensionObject {
  const typeId = reader.readNodeId();
  const encoding = reader.readByte();

  if (encoding !== ExtensionObjectEncoding.None &&
    encoding !== ExtensionObjectEncoding.Binary &&
    encoding !== ExtensionObjectEncoding.Xml) {
    throw new CodecError(`Invalid ExtensionObject encoding byte: ${encoding}. Must be 0, 1, or 2.`);
  }

  if (encoding === ExtensionObjectEncoding.None) {
    return new ExtensionObject(typeId, encoding);
  }

  // Its length determines where the next field begins, whatever the body contains.
  const body = encoding === ExtensionObjectEncoding.Binary ? reader.readByteString() : reader.readString();
  const encodingId = getKnownEncodingId(typeId, decoder);
  if (encodingId !== undefined) {
    try {
      return new ExtensionObject(typeId, encoding, decodeBody(encodingId, body, decoder));
    } catch (error) {
      if (!decoder.allowsMalformedBody(encodingId)) throw error;
    }
  }

  // Copied, as it would otherwise keep the whole received message in memory.
  const opaqueBody = body instanceof Uint8Array ? new Uint8Array(body) : body;
  return new ExtensionObject(typeId, encoding, undefined, opaqueBody);
}

/** The specification and thus the decoder only define numeric ids of namespace 0. */
function getKnownEncodingId({ namespace, identifier }: NodeId, decoder: Decoder): number | undefined {
  return namespace === 0 && typeof identifier === 'number' && decoder.knowsEncodingId(identifier)
    ? identifier
    : undefined;
}

function decodeBody(encodingId: number, body: Uint8Array | string | null, decoder: Decoder): IOpcType {
  if (body === null) {
    throw new CodecError('An encoded ExtensionObject body must have a length');
  }
  const reader = typeof body === 'string' ? new XmlReader(body) : new BinaryReader(body);
  return decoder.decodeWithEncodingId(encodingId, reader);
}

/**
 * Encode an ExtensionObject with its TypeId and body.
 * @see OPC 10000-6 Section 5.2.2.15
 */
export function encodeExtensionObject(writer: IWriter, value: ExtensionObject, encoder: Encoder): void {
  const typeId = value.typeId;
  if (typeId instanceof ExpandedNodeId) {
    encodeExpandedNodeId(writer, typeId);
  } else {
    encodeNodeId(writer, typeId);
  }

  writer.writeByte(value.encoding);

  switch (value.encoding) {
    case ExtensionObjectEncoding.None:
      break;
    case ExtensionObjectEncoding.Binary: {
      if (value.body instanceof Uint8Array || value.body === null) {
        writer.writeByteString(value.body);
        break;
      }
      if (!value.data) {
        throw new CodecError('ExtensionObject with Binary encoding must have data');
      }
      const binaryData = encoder.encodeWithoutId(value.data, 'binary') as Uint8Array;
      writer.writeByteString(binaryData);
      break;
    }
    case ExtensionObjectEncoding.Xml: {
      if (typeof value.body === 'string' || value.body === null) {
        writer.writeString(value.body);
        break;
      }
      if (!value.data) {
        throw new CodecError('ExtensionObject with Xml encoding must have data');
      }
      const xmlString = encoder.encodeWithoutId(value.data, 'xml') as string;
      writer.writeXmlElement(xmlString);
      break;
    }
    default:
      throw new CodecError(`Invalid ExtensionObject encoding: ${value.encoding}`);
  }
}
