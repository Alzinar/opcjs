import { getThumbprint } from '../certificates/certificateCrypto.js'
import { BinaryWriter } from '../codecs/binary/binaryWriter.js'
import { NodeId } from '../types/nodeId.js'
import { concatBytes } from '../utils/bytes.js'

import type { SecurityPolicy, SymmetricAlgorithms } from './securityPolicy.js'

/** NodeId of the RsaEncryptedSecret DataType (OPC 10000-6 A.3). */
const RSA_ENCRYPTED_SECRET_TYPE_ID = NodeId.newNumeric(0, 17545)

/** EncodingMask of an ExtensionObject with a ByteString body. */
const BINARY_BODY = 1

const LENGTH_FIELD_SIZE = 4
const PADDING_SIZE_FIELD_SIZE = 2

type SecretKeys = { signingKey: Uint8Array; encryptingKey: Uint8Array; iv: Uint8Array }

function createRandomKeys(algorithms: SymmetricAlgorithms): SecretKeys {
  const createKey = (length: number) => crypto.getRandomValues(new Uint8Array(length))
  return {
    signingKey: createKey(algorithms.signingKeyLength),
    encryptingKey: createKey(algorithms.encryptingKeyLength),
    iv: createKey(algorithms.initializationVectorLength),
  }
}

function encodeKeyData(keys: SecretKeys): Uint8Array {
  const writer = new BinaryWriter()
  writer.writeByteString(keys.signingKey)
  writer.writeByteString(keys.encryptingKey)
  writer.writeByteString(keys.iv)
  return writer.getData()
}

/** Encodes nonce and secret, padded to a multiple of `blockSize` (Table 183). */
function encodePayload(nonce: Uint8Array, secret: Uint8Array, blockSize: number): Uint8Array {
  const length =
    LENGTH_FIELD_SIZE + nonce.length + LENGTH_FIELD_SIZE + secret.length + PADDING_SIZE_FIELD_SIZE
  const paddingSize = (blockSize - (length % blockSize)) % blockSize
  const writer = new BinaryWriter(length + paddingSize)
  writer.writeByteString(nonce)
  writer.writeByteString(secret)
  writer.writeBytes(new Uint8Array(paddingSize).fill(paddingSize))
  writer.writeUInt16(paddingSize)
  return writer.getData()
}

/**
 * Encrypts and signs a secret in the RsaEncryptedSecret format (OPC 10000-4 §7.40.2.3 and
 * §7.40.2.4). Only the public key of the server is needed: the secret is protected with random
 * symmetric keys, which are encrypted for the server. The signature therefore detects changes, but
 * does not prove who created the secret, and the client needs no certificate.
 *
 * @param policy - RSA based SecurityPolicy selected by the UserTokenPolicy.
 * @param serverCertificate - Trusted certificate of the server, without issuers.
 * @param secret - The secret, e.g. the UTF-8 encoded password or access token.
 * @param serverNonce - Last nonce returned by CreateSession or ActivateSession.
 * @throws If the policy does not encrypt.
 */
export async function encryptRsaSecret(
  policy: SecurityPolicy,
  serverCertificate: Uint8Array,
  secret: Uint8Array,
  serverNonce: Uint8Array,
): Promise<Uint8Array> {
  const algorithms = policy.symmetricAlgorithms
  if (!algorithms) {
    throw new Error(`The SecurityPolicy ${policy.uri} does not encrypt.`)
  }
  const keys = createRandomKeys(algorithms)
  const [thumbprint, encryptedKeyData, encryptedPayload] = await Promise.all([
    getThumbprint(serverCertificate),
    policy.encrypt(serverCertificate, encodeKeyData(keys)),
    algorithms.encrypt(
      keys.encryptingKey,
      keys.iv,
      encodePayload(serverNonce, secret, algorithms.blockSize),
    ),
  ])

  const body = new BinaryWriter()
  body.writeString(policy.uri)
  body.writeByteString(thumbprint)
  body.writeDateTime(new Date())
  body.writeUInt16(encryptedKeyData.length)
  body.writeBytes(encryptedKeyData)

  const bodyLength = body.getLength() + encryptedPayload.length + algorithms.signatureLength
  const header = new BinaryWriter()
  header.writeNodeId(RSA_ENCRYPTED_SECRET_TYPE_ID)
  header.writeByte(BINARY_BODY)
  header.writeInt32(bodyLength)

  // The signature covers everything before it, including the header.
  const signedData = concatBytes(header.getData(), body.getData(), encryptedPayload)
  return concatBytes(signedData, await algorithms.sign(keys.signingKey, signedData))
}
