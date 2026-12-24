import { AES_GCM_IV_LENGTH, AesGcmKey } from '../cryption/aesGcmKey.js'
import { AuthenticatedChunkSecurity } from '../cryption/authenticatedChunkSecurity.js'
import { deriveHkdf } from '../cryption/hkdf.js'
import type { HkdfHash } from '../cryption/hkdf.js'
import type { EphemeralKeyPair, KeyExchangeAlgorithm } from '../cryption/keyExchange.js'
import { MessageSecurityModeEnum } from '../schema/enums.js'
import { concatBytes } from '../utils/bytes.js'

import type { ChannelRole, KeyAgreement, TokenKeyExchange } from './keyAgreement.js'

/** What a key is used for; part of the salt (OPC 10000-6 §6.8.1 and §6.8.3). */
export type KeyPurpose = 'opcua-client' | 'opcua-server' | 'opcua-secret'

/** Algorithms of a SecurityPolicy that negotiates keys with ephemeral keys. */
export type EphemeralKeyAlgorithms = {
  /** EphemeralKeyAlgorithm. */
  readonly keyExchange: KeyExchangeAlgorithm
  /** Hash of the KeyDerivationAlgorithm, which is HKDF. */
  readonly keyDerivationHash: HkdfHash
  /** EncryptionKeyLength in bytes. The SymmetricEncryptionAlgorithm is AES-GCM. */
  readonly encryptionKeyLength: number
}

/**
 * Derives an AES-GCM key and its InitializationVector from a shared secret (OPC 10000-6 §6.8.1,
 * Tables 67 and 68). DerivedSignatureKeyLength is 0, as with every AuthenticatedEncryption.
 *
 * @param senderPublicKey - Ephemeral public key of the side that encrypts with the key.
 * @param receiverPublicKey - Ephemeral public key of the other side.
 */
export async function deriveAesGcmKey(
  { keyDerivationHash, encryptionKeyLength }: EphemeralKeyAlgorithms,
  purpose: KeyPurpose,
  sharedSecret: Uint8Array,
  senderPublicKey: Uint8Array,
  receiverPublicKey: Uint8Array,
): Promise<AesGcmKey> {
  const length = encryptionKeyLength + AES_GCM_IV_LENGTH
  const encodedLength = new Uint8Array(2)
  new DataView(encodedLength.buffer).setUint16(0, length, true)
  const salt = concatBytes(
    encodedLength,
    new TextEncoder().encode(purpose),
    senderPublicKey,
    receiverPublicKey,
  )
  const keyData = await deriveHkdf(keyDerivationHash, sharedSecret, salt, length)
  return AesGcmKey.import(
    keyData.subarray(0, encryptionKeyLength),
    keyData.slice(encryptionKeyLength),
  )
}

/** Combines two secrets of the same length. */
function xorBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  return a.map((value, index) => value ^ (b[index] ?? 0))
}

/**
 * Negotiates keys with ephemeral keys (OPC 10000-6 §6.8.1 and §6.9), for SecurityPolicies with
 * SecureChannelEnhancements: the keys of a renewed token also depend on the secrets of all tokens
 * before, so that every token is bound to the first handshake.
 */
export class EphemeralKeyAgreement implements KeyAgreement {
  /** Input key material (IKM) of the current token; undefined before the first one. */
  private keyMaterial?: Uint8Array

  async startExchange(): Promise<TokenKeyExchange> {
    const keyPair = await this.algorithms.keyExchange.generateKeyPair()
    return {
      nonce: keyPair.publicKey,
      deriveSecurity: (mode, remoteNonce) => this.deriveSecurity(keyPair, mode, remoteNonce),
    }
  }

  private async deriveSecurity(
    keyPair: EphemeralKeyPair,
    mode: MessageSecurityModeEnum,
    remotePublicKey: Uint8Array,
  ): Promise<AuthenticatedChunkSecurity> {
    if (mode !== MessageSecurityModeEnum.Sign && mode !== MessageSecurityModeEnum.SignAndEncrypt) {
      throw new RangeError('The SecurityPolicy requires the SecurityMode Sign or SignAndEncrypt.')
    }
    const sharedSecret = await keyPair.deriveSharedSecret(remotePublicKey)
    const keyMaterial = this.keyMaterial ? xorBytes(sharedSecret, this.keyMaterial) : sharedSecret
    this.keyMaterial = keyMaterial

    const [localPurpose, remotePurpose] =
      this.role === 'client'
        ? (['opcua-client', 'opcua-server'] as const)
        : (['opcua-server', 'opcua-client'] as const)
    const [outgoing, incoming] = await Promise.all([
      deriveAesGcmKey(this.algorithms, localPurpose, keyMaterial, keyPair.publicKey, remotePublicKey),
      deriveAesGcmKey(this.algorithms, remotePurpose, keyMaterial, remotePublicKey, keyPair.publicKey),
    ])
    return new AuthenticatedChunkSecurity(
      outgoing,
      incoming,
      mode === MessageSecurityModeEnum.SignAndEncrypt,
    )
  }

  constructor(
    private readonly role: ChannelRole,
    private readonly algorithms: EphemeralKeyAlgorithms,
  ) {}
}
