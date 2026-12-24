import { getThumbprint } from '../certificates/certificateCrypto.js'
import { BinaryWriter } from '../codecs/binary/binaryWriter.js'
import { concatBytes } from '../utils/bytes.js'

import { encodeSecretHeader, encodeSecretPayload } from './encryptedSecret.js'
import type { SecurityPolicy, SymmetricAlgorithms } from './securityPolicy.js'

/** Identifier of the RsaEncryptedSecret DataType in namespace 0 (OPC 10000-6 A.3). */
const RSA_ENCRYPTED_SECRET_TYPE_ID = 17545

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
      encodeSecretPayload(serverNonce, secret, algorithms.blockSize),
    ),
  ])

  const header = encodeSecretHeader({
    typeId: RSA_ENCRYPTED_SECRET_TYPE_ID,
    securityPolicyUri: policy.uri,
    certificate: thumbprint,
    keyData: encryptedKeyData,
    remainingLength: encryptedPayload.length + algorithms.signatureLength,
  })
  // The signature covers everything before it, including the header.
  const signedData = concatBytes(header, encryptedPayload)
  return concatBytes(signedData, await algorithms.sign(keys.signingKey, signedData))
}
