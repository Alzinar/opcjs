import {
  AES_BLOCK_SIZE,
  decryptAesCbc,
  encryptAesCbc,
  importAesCbcKey,
} from '../cryption/aesCbc.js'
import { ChunkSecurity } from '../cryption/chunkSecurity.js'
import type { CipherBlockSizes } from '../cryption/chunkSecurity.js'
import {
  HMAC_SHA256_LENGTH,
  importHmacSha256Key,
  signHmacSha256,
  verifyHmacSha256,
} from '../cryption/hmacSha256.js'
import { derivePSha256 } from '../cryption/pSha256.js'
import type { RsaOaep } from '../cryption/rsaOaep.js'
import type { SignatureAlgorithm } from '../cryption/signatureAlgorithms.js'
import { MessageSecurityModeEnum } from '../schema/enums.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import { checkCertificateRequirements, hasKeyType } from './certificateRequirements.js'
import type { SecurityPolicy, SymmetricAlgorithms } from './securityPolicy.js'
import { getSecurityPolicyName } from './securityPolicyName.js'

// These limits are the same for all policies, see the conformance units "…_Limits".
const DERIVED_SIGNATURE_KEY_LENGTH = 32
const SECURE_CHANNEL_NONCE_LENGTH = 32

/** Keys larger than this need the ExtraPaddingSize field (OPC 10000-6 §6.7.2.5.1). */
const MAX_KEY_BITS_WITHOUT_EXTRA_PADDING = 2048

/** What distinguishes the SecurityPolicies that use RSA for signatures and encryption. */
export type RsaSecurityPolicyParameters = {
  uri: string
  securityLevel: number
  /** AsymmetricSignatureAlgorithm. */
  signature: SignatureAlgorithm
  /** AsymmetricEncryptionAlgorithm. */
  encryption: RsaOaep
  /** EncryptionKeyLength of the SymmetricEncryptionAlgorithm AES-CBC in bytes. */
  encryptionKeyLength: number
  /** Selects the private key for {@link signature}. */
  getSigningKey: (identity: ApplicationIdentity) => CryptoKey | undefined
  /** Selects the private key for {@link encryption}. */
  getDecryptionKey: (identity: ApplicationIdentity) => CryptoKey | undefined
}

/**
 * SecurityPolicy that transmits the nonces encrypted with RSA. They are random numbers, and the
 * only input for the keys of a SecurityToken.
 */
export type RsaSecurityPolicy = Omit<SecurityPolicy, 'createAsymmetricSecurity'> & {
  /** Creates a random nonce with the SecureChannelNonceLength of the policy. */
  createNonce(): Uint8Array

  createAsymmetricSecurity(
    local: ApplicationIdentity,
    remoteCertificate: Uint8Array,
  ): Promise<ChunkSecurity>

  /** Derives the keys of a SecurityToken from the exchanged nonces (OPC 10000-6 §6.7.6). */
  createSymmetricSecurity(
    mode: MessageSecurityModeEnum,
    localNonce: Uint8Array,
    remoteNonce: Uint8Array,
  ): Promise<ChunkSecurity>
}

type SymmetricKeys = { signingKey: CryptoKey; encryptingKey: CryptoKey; iv: Uint8Array }

const AES_BLOCK_SIZES: CipherBlockSizes = {
  plainTextBlockSize: AES_BLOCK_SIZE,
  cipherTextBlockSize: AES_BLOCK_SIZE,
  hasExtraPaddingSize: false,
}

/** Derives the keys of one direction (OPC 10000-6 §6.7.6, Tables 65 and 66). */
async function deriveKeys(
  secret: Uint8Array,
  seed: Uint8Array,
  encryptionKeyLength: number,
): Promise<SymmetricKeys> {
  const encryptingKeyEnd = DERIVED_SIGNATURE_KEY_LENGTH + encryptionKeyLength
  const keyData = await derivePSha256(secret, seed, encryptingKeyEnd + AES_BLOCK_SIZE)
  return {
    signingKey: await importHmacSha256Key(keyData.subarray(0, DERIVED_SIGNATURE_KEY_LENGTH)),
    encryptingKey: await importAesCbcKey(
      keyData.subarray(DERIVED_SIGNATURE_KEY_LENGTH, encryptingKeyEnd),
      encryptionKeyLength,
    ),
    iv: keyData.slice(encryptingKeyEnd),
  }
}

async function createSymmetricSecurity(
  mode: MessageSecurityModeEnum,
  localNonce: Uint8Array,
  remoteNonce: Uint8Array,
  encryptionKeyLength: number,
): Promise<ChunkSecurity> {
  if (mode !== MessageSecurityModeEnum.Sign && mode !== MessageSecurityModeEnum.SignAndEncrypt) {
    throw new RangeError('The SecurityPolicy requires the SecurityMode Sign or SignAndEncrypt.')
  }
  // Each side sends with keys made from the nonce of the other side (secret) and its own (seed).
  const [own, remote] = await Promise.all([
    deriveKeys(remoteNonce, localNonce, encryptionKeyLength),
    deriveKeys(localNonce, remoteNonce, encryptionKeyLength),
  ])
  const isEncrypted = mode === MessageSecurityModeEnum.SignAndEncrypt
  return new ChunkSecurity(
    {
      signatureLength: HMAC_SHA256_LENGTH,
      sign: (data) => signHmacSha256(own.signingKey, data),
      encryption: isEncrypted
        ? {
            ...AES_BLOCK_SIZES,
            encrypt: (plainText) => encryptAesCbc(own.encryptingKey, own.iv, plainText),
          }
        : undefined,
    },
    {
      signatureLength: HMAC_SHA256_LENGTH,
      verify: (data, signature) => verifyHmacSha256(remote.signingKey, data, signature),
      encryption: isEncrypted
        ? {
            ...AES_BLOCK_SIZES,
            decrypt: (cipherText) => decryptAesCbc(remote.encryptingKey, remote.iv, cipherText),
          }
        : undefined,
    },
  )
}

function createSymmetricAlgorithms(encryptionKeyLength: number): SymmetricAlgorithms {
  return {
    signingKeyLength: DERIVED_SIGNATURE_KEY_LENGTH,
    encryptingKeyLength: encryptionKeyLength,
    initializationVectorLength: AES_BLOCK_SIZE,
    blockSize: AES_BLOCK_SIZE,
    signatureLength: HMAC_SHA256_LENGTH,
    encrypt: async (encryptingKey, iv, plainText) =>
      encryptAesCbc(await importAesCbcKey(encryptingKey, encryptionKeyLength), iv, plainText),
    decrypt: async (encryptingKey, iv, cipherText) =>
      decryptAesCbc(await importAesCbcKey(encryptingKey, encryptionKeyLength), iv, cipherText),
    sign: async (signingKey, data) => signHmacSha256(await importHmacSha256Key(signingKey), data),
    verify: async (signingKey, data, signature) =>
      verifyHmacSha256(await importHmacSha256Key(signingKey), data, signature),
  }
}

/**
 * Creates a SecurityPolicy that uses RSA for OpenSecureChannel messages, and AES-CBC and
 * HMAC-SHA2-256 for all others, with keys derived by P-SHA2-256.
 */
export function createRsaSecurityPolicy(
  parameters: RsaSecurityPolicyParameters,
): RsaSecurityPolicy {
  const { uri, signature, encryption, encryptionKeyLength } = parameters
  const name = getSecurityPolicyName(uri)

  const requireKey = (key: CryptoKey | undefined): CryptoKey => {
    if (!key) {
      throw new Error(`The own certificate has no private key in the form that ${name} needs.`)
    }
    return key
  }
  const getSigningKey = (identity: ApplicationIdentity): CryptoKey =>
    requireKey(parameters.getSigningKey(identity))
  const getDecryptionKey = (identity: ApplicationIdentity): CryptoKey =>
    requireKey(parameters.getDecryptionKey(identity))

  const getBlockSizes = (key: CryptoKey): CipherBlockSizes => ({
    plainTextBlockSize: encryption.getPlainTextBlockSize(key),
    cipherTextBlockSize: encryption.getCipherTextBlockSize(key),
    hasExtraPaddingSize:
      (key.algorithm as RsaHashedKeyAlgorithm).modulusLength > MAX_KEY_BITS_WITHOUT_EXTRA_PADDING,
  })

  const createNonce = (): Uint8Array =>
    crypto.getRandomValues(new Uint8Array(SECURE_CHANNEL_NONCE_LENGTH))

  return {
    uri,
    securityLevel: parameters.securityLevel,
    certificateKeyType: 'rsa',
    asymmetricSignatureUri: signature.uri,
    asymmetricEncryptionUri: encryption.uri,
    symmetricAlgorithms: createSymmetricAlgorithms(encryptionKeyLength),
    hasLegacySequenceNumbers: true,
    createNonce,
    isNonceValid: (nonce) => nonce?.length === SECURE_CHANNEL_NONCE_LENGTH,
    checkCertificate: (certificate) => {
      checkCertificateRequirements(certificate, name, 'rsa')
    },
    isIdentityUsable: (identity) =>
      hasKeyType(identity.certificate, 'rsa') &&
      !!parameters.getSigningKey(identity) && !!parameters.getDecryptionKey(identity),

    createAsymmetricSecurity: async (local, remoteCertificate) => {
      const [encryptionKey, verificationKey] = await Promise.all([
        encryption.importPublicKey(remoteCertificate),
        signature.importPublicKey(remoteCertificate),
      ])
      const signingKey = getSigningKey(local)
      const decryptionKey = getDecryptionKey(local)
      return new ChunkSecurity(
        {
          signatureLength: signature.getSignatureLength(signingKey),
          sign: (data) => signature.sign(signingKey, data),
          encryption: {
            ...getBlockSizes(encryptionKey),
            encrypt: (plainText) => encryption.encrypt(encryptionKey, plainText),
          },
        },
        {
          signatureLength: signature.getSignatureLength(verificationKey),
          verify: (data, received) => signature.verify(verificationKey, data, received),
          encryption: {
            ...getBlockSizes(decryptionKey),
            decrypt: (cipherText) => encryption.decrypt(decryptionKey, cipherText),
          },
        },
      )
    },

    createSymmetricSecurity: (mode, localNonce, remoteNonce) =>
      createSymmetricSecurity(mode, localNonce, remoteNonce, encryptionKeyLength),

    // Both ends do the same, and every token has independent keys.
    createKeyAgreement: () => ({
      startExchange: () => {
        const nonce = createNonce()
        return Promise.resolve({
          nonce,
          deriveSecurity: (mode, remoteNonce) =>
            createSymmetricSecurity(mode, nonce, remoteNonce, encryptionKeyLength),
        })
      },
    }),

    getSignatureLength: (local) => signature.getSignatureLength(getSigningKey(local)),
    getRemoteSignatureLength: async (certificate) =>
      signature.getSignatureLength(await signature.importPublicKey(certificate)),
    sign: async (local, data) => signature.sign(getSigningKey(local), data),
    verify: async (certificate, data, received) =>
      signature.verify(await signature.importPublicKey(certificate), data, received),
    encrypt: async (certificate, plainText) =>
      encryption.encrypt(await encryption.importPublicKey(certificate), plainText),
    decrypt: async (local, cipherText) => encryption.decrypt(getDecryptionKey(local), cipherText),
  }
}
