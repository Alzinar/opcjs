/** Encoding shared by the EncryptedSecret DataTypes (OPC 10000-4 §7.40.2.3, Table 183). */
import { BinaryReader } from '../codecs/binary/binaryReader.js'
import { BinaryWriter } from '../codecs/binary/binaryWriter.js'
import { SecurityChecksFailedError } from '../cryption/securityChecksFailedError.js'
import { NodeId } from '../types/nodeId.js'
import { areBytesEqual, concatBytes } from '../utils/bytes.js'

/** Identifier of the RsaEncryptedSecret DataType in namespace 0 (OPC 10000-6 A.3). */
export const RSA_ENCRYPTED_SECRET_TYPE_ID = 17545

/** Identifier of the EccEncryptedSecret DataType in namespace 0 (OPC 10000-6 A.3). */
export const ECC_ENCRYPTED_SECRET_TYPE_ID = 17546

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

/** The fields in front of the payload of a received secret. */
export type ReceivedSecretHeader = Omit<EncryptedSecretHeader, 'remainingLength'> & {
  /** Where the payload starts. */
  payloadOffset: number
}

/** Runs a decryption, and hides the reason if it fails (see {@link SecurityChecksFailedError}). */
export async function hideFailureReason<T>(decrypt: () => Promise<T>): Promise<T> {
  try {
    return await decrypt()
  } catch {
    throw new SecurityChecksFailedError()
  }
}

function assertValid(condition: boolean): asserts condition {
  if (!condition) {
    throw new SecurityChecksFailedError()
  }
}

/**
 * Returns the DataType of a secret in one of the EncryptedSecret formats, or `undefined` if it has
 * another format, e.g. the legacy one (OPC 10000-4 §7.40.2.1).
 */
export function getEncryptedSecretTypeId(data: Uint8Array): number | undefined {
  try {
    const { namespace, identifier } = new BinaryReader(data).readNodeId()
    const isKnown =
      namespace === 0 &&
      (identifier === RSA_ENCRYPTED_SECRET_TYPE_ID || identifier === ECC_ENCRYPTED_SECRET_TYPE_ID)
    return isKnown ? identifier : undefined
  } catch {
    return undefined
  }
}

/**
 * Decodes the fields in front of the payload. The SigningTime is ignored: the nonce in the payload
 * proves that the secret is recent.
 *
 * @throws If the data has another type or SecurityPolicy, or is malformed.
 */
export function decodeSecretHeader(
  data: Uint8Array,
  expected: Pick<EncryptedSecretHeader, 'typeId' | 'securityPolicyUri'>,
): ReceivedSecretHeader {
  assertValid(getEncryptedSecretTypeId(data) === expected.typeId)
  const reader = new BinaryReader(data)
  reader.readNodeId()
  assertValid(reader.readByte() === BINARY_BODY)
  assertValid(reader.readInt32() === data.length - reader.getPosition())
  assertValid(reader.readString() === expected.securityPolicyUri)
  const certificate = reader.readByteString() ?? new Uint8Array(0)
  reader.readDateTime()
  const keyDataLength = reader.readUInt16()
  const keyDataOffset = reader.getPosition()
  const payloadOffset = keyDataOffset + keyDataLength
  assertValid(payloadOffset <= data.length)
  return {
    ...expected,
    certificate,
    keyData: data.subarray(keyDataOffset, payloadOffset),
    payloadOffset,
  }
}

/** Decodes consecutive ByteStrings, which have to fill `data` completely. */
export function decodeKeyData(data: Uint8Array, count: number): Uint8Array[] {
  const reader = new BinaryReader(data)
  const parts = Array.from({ length: count }, () => reader.readByteString() ?? new Uint8Array(0))
  assertValid(reader.getPosition() === data.length)
  return parts
}

/**
 * Reverts {@link encodeSecretPayload}.
 *
 * @returns The secret.
 * @throws If the nonce or the padding is wrong.
 */
export function decodeSecretPayload(payload: Uint8Array, expectedNonce: Uint8Array): Uint8Array {
  const reader = new BinaryReader(payload)
  const nonce = reader.readByteString() ?? new Uint8Array(0)
  assertValid(areBytesEqual(nonce, expectedNonce))
  const secret = reader.readByteString() ?? new Uint8Array(0)
  const padding = payload.subarray(reader.getPosition(), payload.length - PADDING_SIZE_FIELD_SIZE)
  const paddingSize = new BinaryReader(
    payload.subarray(payload.length - PADDING_SIZE_FIELD_SIZE),
  ).readUInt16()
  assertValid(reader.getPosition() + paddingSize + PADDING_SIZE_FIELD_SIZE === payload.length)
  assertValid(padding.every((value) => value === (paddingSize & 0xff)))
  return secret
}
