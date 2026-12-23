import { parseCertificate } from '../certificates/certificateCrypto.js'
import {
  AES256_KEY_LENGTH,
  AES_BLOCK_SIZE,
  decryptAes256Cbc,
  encryptAes256Cbc,
  importAes256CbcKey,
} from '../cryption/aes256Cbc.js'
import { ChunkSecurity } from '../cryption/chunkSecurity.js'
import type { CipherBlockSizes } from '../cryption/chunkSecurity.js'
import {
  HMAC_SHA256_LENGTH,
  importHmacSha256Key,
  signHmacSha256,
  verifyHmacSha256,
} from '../cryption/hmacSha256.js'
import { derivePSha256 } from '../cryption/pSha256.js'
import {
  decryptRsaOaepSha1,
  encryptRsaOaepSha1,
  getRsaOaepSha1CipherTextBlockSize,
  getRsaOaepSha1PlainTextBlockSize,
  importRsaOaepSha1PublicKey,
  RSA_OAEP_SHA1_URI,
} from '../cryption/rsaOaepSha1.js'
import {
  importRsaPkcs15Sha256PublicKey,
  RSA_PKCS15_SHA256_URI,
  signRsaPkcs15Sha256,
  verifyRsaPkcs15Sha256,
} from '../cryption/rsaPkcs15Sha256.js'
import { MessageSecurityModeEnum } from '../schema/enums.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import { CertificatePolicyError } from './certificatePolicyError.js'
import type { SecurityPolicy, SymmetricAlgorithms } from './securityPolicy.js'

/** URI of SecurityPolicy Basic256Sha256. */
export const SECURITY_POLICY_BASIC256SHA256_URI =
  'http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256'

// Conformance unit "Basic256Sha256_Limits".
const DERIVED_SIGNATURE_KEY_LENGTH = 32
const MIN_ASYMMETRIC_KEY_BITS = 2048
const MAX_ASYMMETRIC_KEY_BITS = 4096
const SECURE_CHANNEL_NONCE_LENGTH = 32

/** Keys larger than this need the ExtraPaddingSize field (OPC 10000-6 §6.7.2.5.1). */
const MAX_KEY_BITS_WITHOUT_EXTRA_PADDING = 2048

/** The conformance unit CertificateSignatureAlgorithm_RSA-PKCS15-SHA2-256 allows all three. */
const CERTIFICATE_SIGNATURE_HASHES = ['SHA-256', 'SHA-384', 'SHA-512']

type SymmetricKeys = { signingKey: CryptoKey; encryptingKey: CryptoKey; iv: Uint8Array }

/** Derives the keys of one direction (OPC 10000-6 §6.7.6, Tables 65 and 66). */
async function deriveKeys(secret: Uint8Array, seed: Uint8Array): Promise<SymmetricKeys> {
  const encryptingKeyEnd = DERIVED_SIGNATURE_KEY_LENGTH + AES256_KEY_LENGTH
  const keyData = await derivePSha256(secret, seed, encryptingKeyEnd + AES_BLOCK_SIZE)
  return {
    signingKey: await importHmacSha256Key(keyData.subarray(0, DERIVED_SIGNATURE_KEY_LENGTH)),
    encryptingKey: await importAes256CbcKey(
      keyData.subarray(DERIVED_SIGNATURE_KEY_LENGTH, encryptingKeyEnd),
    ),
    iv: keyData.slice(encryptingKeyEnd),
  }
}

function getRsaBlockSizes(key: CryptoKey): CipherBlockSizes {
  const { modulusLength } = key.algorithm as RsaHashedKeyAlgorithm
  return {
    plainTextBlockSize: getRsaOaepSha1PlainTextBlockSize(key),
    cipherTextBlockSize: getRsaOaepSha1CipherTextBlockSize(key),
    hasExtraPaddingSize: modulusLength > MAX_KEY_BITS_WITHOUT_EXTRA_PADDING,
  }
}

const AES_BLOCK_SIZES: CipherBlockSizes = {
  plainTextBlockSize: AES_BLOCK_SIZE,
  cipherTextBlockSize: AES_BLOCK_SIZE,
  hasExtraPaddingSize: false,
}

const symmetricAlgorithms: SymmetricAlgorithms = {
  signingKeyLength: DERIVED_SIGNATURE_KEY_LENGTH,
  encryptingKeyLength: AES256_KEY_LENGTH,
  initializationVectorLength: AES_BLOCK_SIZE,
  blockSize: AES_BLOCK_SIZE,
  signatureLength: HMAC_SHA256_LENGTH,
  encrypt: async (encryptingKey, iv, plainText) =>
    encryptAes256Cbc(await importAes256CbcKey(encryptingKey), iv, plainText),
  sign: async (signingKey, data) => signHmacSha256(await importHmacSha256Key(signingKey), data),
}

function checkCertificate(certificateDer: Uint8Array): void {
  const certificate = parseCertificate(certificateDer)

  const keyAlgorithm = certificate.publicKey.algorithm as Partial<RsaHashedKeyAlgorithm>
  const keyBits = keyAlgorithm.modulusLength
  if (!keyAlgorithm.name?.startsWith('RSA') || keyBits === undefined) {
    throw new CertificatePolicyError('Basic256Sha256 requires a certificate with an RSA key.')
  }
  if (keyBits < MIN_ASYMMETRIC_KEY_BITS || keyBits > MAX_ASYMMETRIC_KEY_BITS) {
    throw new CertificatePolicyError(
      `Basic256Sha256 requires an RSA key of ${MIN_ASYMMETRIC_KEY_BITS} to ` +
        `${MAX_ASYMMETRIC_KEY_BITS} bits, the certificate has ${keyBits} bits.`,
    )
  }

  // Some algorithms, e.g. Ed25519, have no separate hash.
  const signature: { name: string; hash?: Algorithm } = certificate.signatureAlgorithm
  const hashName = signature.hash?.name ?? 'no hash'
  if (
    signature.name !== 'RSASSA-PKCS1-v1_5' ||
    !CERTIFICATE_SIGNATURE_HASHES.includes(hashName)
  ) {
    throw new CertificatePolicyError(
      `Basic256Sha256 does not allow certificates signed with ${signature.name} and ${hashName}.`,
    )
  }
}

async function createAsymmetricSecurity(
  local: ApplicationIdentity,
  remoteCertificate: Uint8Array,
): Promise<ChunkSecurity> {
  const [encryptionKey, verificationKey] = await Promise.all([
    importRsaOaepSha1PublicKey(remoteCertificate),
    importRsaPkcs15Sha256PublicKey(remoteCertificate),
  ])
  // An RSA signature is as long as the modulus, and so is a ciphertext block.
  return new ChunkSecurity(
    {
      signatureLength: getRsaOaepSha1CipherTextBlockSize(local.decryptionKey),
      sign: (data) => signRsaPkcs15Sha256(local.signingKey, data),
      encryption: {
        ...getRsaBlockSizes(encryptionKey),
        encrypt: (plainText) => encryptRsaOaepSha1(encryptionKey, plainText),
      },
    },
    {
      signatureLength: getRsaOaepSha1CipherTextBlockSize(encryptionKey),
      verify: (data, signature) => verifyRsaPkcs15Sha256(verificationKey, data, signature),
      encryption: {
        ...getRsaBlockSizes(local.decryptionKey),
        decrypt: (cipherText) => decryptRsaOaepSha1(local.decryptionKey, cipherText),
      },
    },
  )
}

async function createSymmetricSecurity(
  mode: MessageSecurityModeEnum,
  localNonce: Uint8Array,
  remoteNonce: Uint8Array,
): Promise<ChunkSecurity> {
  if (mode !== MessageSecurityModeEnum.Sign && mode !== MessageSecurityModeEnum.SignAndEncrypt) {
    throw new RangeError('Basic256Sha256 requires the SecurityMode Sign or SignAndEncrypt.')
  }
  // Each side sends with keys made from the nonce of the other side (secret) and its own (seed).
  const [own, remote] = await Promise.all([
    deriveKeys(remoteNonce, localNonce),
    deriveKeys(localNonce, remoteNonce),
  ])
  const isEncrypted = mode === MessageSecurityModeEnum.SignAndEncrypt
  return new ChunkSecurity(
    {
      signatureLength: HMAC_SHA256_LENGTH,
      sign: (data) => signHmacSha256(own.signingKey, data),
      encryption: isEncrypted
        ? {
            ...AES_BLOCK_SIZES,
            encrypt: (plainText) => encryptAes256Cbc(own.encryptingKey, own.iv, plainText),
          }
        : undefined,
    },
    {
      signatureLength: HMAC_SHA256_LENGTH,
      verify: (data, signature) => verifyHmacSha256(remote.signingKey, data, signature),
      encryption: isEncrypted
        ? {
            ...AES_BLOCK_SIZES,
            decrypt: (cipherText) => decryptAes256Cbc(remote.encryptingKey, remote.iv, cipherText),
          }
        : undefined,
    },
  )
}

/**
 * SecurityPolicy [B] – Basic256Sha256 (https://profiles.opcfoundation.org/profile/2059).
 *
 * RSA-OAEP-SHA1 and RSA-PKCS15-SHA2-256 secure the OpenSecureChannel messages, AES256-CBC and
 * HMAC-SHA2-256 all others, with keys derived by P-SHA2-256.
 */
export const securityPolicyBasic256Sha256: SecurityPolicy = {
  uri: SECURITY_POLICY_BASIC256SHA256_URI,
  securityLevel: 1,
  asymmetricSignatureUri: RSA_PKCS15_SHA256_URI,
  asymmetricEncryptionUri: RSA_OAEP_SHA1_URI,
  symmetricAlgorithms,
  createNonce: () => crypto.getRandomValues(new Uint8Array(SECURE_CHANNEL_NONCE_LENGTH)),
  isNonceValid: (nonce) => nonce?.length === SECURE_CHANNEL_NONCE_LENGTH,
  checkCertificate,
  createAsymmetricSecurity,
  createSymmetricSecurity,
  sign: (local, data) => signRsaPkcs15Sha256(local.signingKey, data),
  verify: async (certificate, data, signature) =>
    verifyRsaPkcs15Sha256(await importRsaPkcs15Sha256PublicKey(certificate), data, signature),
  encrypt: async (certificate, plainText) =>
    encryptRsaOaepSha1(await importRsaOaepSha1PublicKey(certificate), plainText),
}
