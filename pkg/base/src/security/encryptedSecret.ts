/** Encoding shared by the EncryptedSecret DataTypes (OPC 10000-4 §7.40.2.3, Table 183). */
import { BinaryWriter } from '../codecs/binary/binaryWriter.js'
import { NodeId } from '../types/nodeId.js'
import { concatBytes } from '../utils/bytes.js'

/** EncodingMask of an ExtensionObject with a ByteString body. */
const BINARY_BODY = 1

const LENGTH_FIELD_SIZE = 4
const PADDING_SIZE_FIELD_SIZE = 2

/** The fields in front of the payload. */
export type EncryptedSecretHeader = {
  /** Identifier of the DataType in namespace 0. */
  typeId: number
  securityPolicyUri: string
  /** Certificate, or its thumbprint, depending on the DataType. */
  certificate: Uint8Array
  keyData: Uint8Array
  /** Length of everything that follows the KeyData, which is needed for the Length field. */
  remainingLength: number
}

/** Encodes all fields in front of the payload, with the current time as SigningTime. */
export function encodeSecretHeader(header: EncryptedSecretHeader): Uint8Array {
  const body = new BinaryWriter()
  body.writeString(header.securityPolicyUri)
  body.writeByteString(header.certificate)
  body.writeDateTime(new Date())
  body.writeUInt16(header.keyData.length)
  body.writeBytes(header.keyData)

  const prefix = new BinaryWriter()
  prefix.writeNodeId(NodeId.newNumeric(0, header.typeId))
  prefix.writeByte(BINARY_BODY)
  prefix.writeInt32(body.getLength() + header.remainingLength)
  return concatBytes(prefix.getData(), body.getData())
}

/**
 * Encodes nonce and secret, padded to a multiple of `blockSize`.
 *
 * @param minSecretLength - Padding and secret together are at least that long, so that the length
 *   of a very short secret is hidden (OPC 10000-6 §6.8.3).
 */
export function encodeSecretPayload(
  nonce: Uint8Array,
  secret: Uint8Array,
  blockSize: number,
  minSecretLength = 0,
): Uint8Array {
  const length =
    LENGTH_FIELD_SIZE + nonce.length + LENGTH_FIELD_SIZE + secret.length + PADDING_SIZE_FIELD_SIZE
  let paddingSize = (blockSize - (length % blockSize)) % blockSize
  if (paddingSize + secret.length < minSecretLength) {
    paddingSize += blockSize
  }
  const writer = new BinaryWriter(length + paddingSize)
  writer.writeByteString(nonce)
  writer.writeByteString(secret)
  writer.writeBytes(new Uint8Array(paddingSize).fill(paddingSize))
  writer.writeUInt16(paddingSize)
  return writer.getData()
}
