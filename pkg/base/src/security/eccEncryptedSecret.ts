import { splitCertificateChain } from '../certificates/certificateCrypto.js'
import { BinaryWriter } from '../codecs/binary/binaryWriter.js'
import { AES_GCM_TAG_LENGTH } from '../cryption/aesGcmKey.js'
import type { EphemeralKeyPair } from '../cryption/keyExchange.js'
import { SecurityChecksFailedError } from '../cryption/securityChecksFailedError.js'
import { areBytesEqual, concatBytes } from '../utils/bytes.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import {
  decodeKeyData,
  decodeSecretHeader,
  decodeSecretPayload,
  ECC_ENCRYPTED_SECRET_TYPE_ID,
  encodeSecretHeader,
  encodeSecretPayload,
  hideFailureReason,
} from './encryptedSecret.js'
import { deriveAesGcmKey } from './ephemeralKeyAgreement.js'
import type { SecurityPolicy } from './securityPolicy.js'

/** Block size that OPC 10000-6 §6.8.3 demands for AuthenticatedEncryption. */
const PADDING_BLOCK_SIZE = 16

/** The key is used only once, so its InitializationVector is not changed. */
const ONLY_USE = { tokenId: 0, lastSequenceNumber: 0 }

/**
 * Encrypts and signs a secret in the EccEncryptedSecret format (OPC 10000-4 §7.40.2.5,
 * OPC 10000-6 §6.8.3), which policies with ECC and RSA_DH use. The symmetric key results from an
 * ephemeral key of the server and a new one of the client.
 *
 * @param policy - SecurityPolicy with SecureChannelEnhancements, selected by the UserTokenPolicy.
 * @param sender - Identity of the client, which signs the result.
 * @param receiverPublicKey - Ephemeral public key of the server, whose signature was verified. It
 *   must not be used again after the server has accepted the secret.
 * @param secret - The secret, e.g. the UTF-8 encoded password or access token.
 * @param serverNonce - Last nonce returned by CreateSession or ActivateSession.
 * @throws {InvalidPublicKeyError} If `receiverPublicKey` is not a valid key.
 */
export async function encryptEccSecret(
  policy: SecurityPolicy,
  sender: ApplicationIdentity,
  receiverPublicKey: Uint8Array,
  secret: Uint8Array,
  serverNonce: Uint8Array,
): Promise<Uint8Array> {
  if (!policy.enhancements) {
    throw new Error(`The SecurityPolicy ${policy.uri} has no ephemeral keys.`)
  }
  const { publicKey: senderPublicKey, deriveSharedSecret } =
    await policy.enhancements.keyExchange.generateKeyPair()
  const encryptingKey = await deriveAesGcmKey(
    policy.enhancements,
    'opcua-secret',
    await deriveSharedSecret(receiverPublicKey),
    senderPublicKey,
    receiverPublicKey,
  )

  const keyData = new BinaryWriter()
  keyData.writeByteString(senderPublicKey)
  keyData.writeByteString(receiverPublicKey)
  const payload = encodeSecretPayload(serverNonce, secret, PADDING_BLOCK_SIZE, PADDING_BLOCK_SIZE)
  const header = encodeSecretHeader({
    typeId: ECC_ENCRYPTED_SECRET_TYPE_ID,
    securityPolicyUri: policy.uri,
    certificate: sender.certificateChain ?? sender.certificate,
    keyData: keyData.getData(),
    remainingLength: payload.length + AES_GCM_TAG_LENGTH + policy.getSignatureLength(sender),
  })
  // All fields in front of the payload are authenticated; the signature covers everything.
  const signedData = concatBytes(header, await encryptingKey.seal(header, payload, ONLY_USE))
  return concatBytes(signedData, await policy.sign(sender, signedData))
}

/**
 * Decrypts a secret created by {@link encryptEccSecret}.
 *
 * @param policy - SecurityPolicy with SecureChannelEnhancements, selected by the UserTokenPolicy.
 * @param senderCertificate - Validated certificate of the client on the SecureChannel, without
 *   issuers. The secret has to be signed with it.
 * @param receiver - Ephemeral key that was sent to the client. Do not use it again once the secret
 *   was accepted.
 * @param serverNonce - Last nonce sent in a CreateSession or ActivateSession response.
 * @returns The secret, e.g. the UTF-8 encoded password.
 * @throws {SecurityChecksFailedError} If the secret is invalid. The reason is not disclosed.
 */
export async function decryptEccSecret(
  policy: SecurityPolicy,
  senderCertificate: Uint8Array,
  receiver: EphemeralKeyPair,
  encrypted: Uint8Array,
  serverNonce: Uint8Array,
): Promise<Uint8Array> {
  const { enhancements } = policy
  if (!enhancements) {
    throw new Error(`The SecurityPolicy ${policy.uri} has no ephemeral keys.`)
  }
  return hideFailureReason(async () => {
    const header = decodeSecretHeader(encrypted, {
      typeId: ECC_ENCRYPTED_SECRET_TYPE_ID,
      securityPolicyUri: policy.uri,
    })
    // The certificate may be omitted, as the server knows it already (OPC 10000-4 Table 186).
    const isFromSender =
      header.certificate.length === 0 ||
      areBytesEqual(splitCertificateChain(header.certificate)[0], senderCertificate)
    const [senderPublicKey, receiverPublicKey] = decodeKeyData(header.keyData, 2)
    if (!isFromSender || !areBytesEqual(receiverPublicKey, receiver.publicKey)) {
      throw new SecurityChecksFailedError()
    }

    const signatureOffset = encrypted.length - (await policy.getRemoteSignatureLength(senderCertificate))
    const isSigned =
      signatureOffset >= header.payloadOffset &&
      (await policy.verify(
        senderCertificate,
        encrypted.subarray(0, signatureOffset),
        encrypted.subarray(signatureOffset),
      ))
    if (!isSigned) {
      throw new SecurityChecksFailedError()
    }

    const decryptingKey = await deriveAesGcmKey(
      enhancements,
      'opcua-secret',
      await receiver.deriveSharedSecret(senderPublicKey),
      senderPublicKey,
      receiverPublicKey,
    )
    const payload = await decryptingKey.open(
      encrypted.subarray(0, header.payloadOffset),
      encrypted.subarray(header.payloadOffset, signatureOffset),
      ONLY_USE,
    )
    return decodeSecretPayload(payload, serverNonce)
  })
}
