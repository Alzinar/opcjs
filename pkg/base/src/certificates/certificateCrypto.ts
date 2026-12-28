import 'reflect-metadata'
import * as x509 from '@peculiar/x509'

import { CERTIFICATE_KEY_TYPES } from './certificateKeyType.js'
import type { CertificateKeyType } from './certificateKeyType.js'
import type { CertificateSubject, CertificateValidationResult, ICertificateStore } from './iCertificateStore.js'

// `@peculiar/x509` works isomorphically on top of WebCrypto but needs a provider
// wired in once; the global `crypto` is available in both browsers and Node >= 19.
x509.cryptoProvider.set(crypto)

type KeyParameters = {
  keyGeneration: RsaHashedKeyGenParams | (EcKeyGenParams & EcdsaParams) | { name: 'Ed25519' }
  keyUsages: x509.KeyUsageFlags
}

/** Key usages that OPC 10000-6 §6.2.2, Table 50 demands for ECC keys. */
const ECC_KEY_USAGES = x509.KeyUsageFlags.digitalSignature

/**
 * WebCrypto parameters of the generated keys and certificates. The hashes are the ones that the
 * SecurityPolicies allow for certificates with these keys ("CertificateSignatureAlgorithm_…").
 */
const KEY_PARAMETERS: Record<CertificateKeyType, KeyParameters> = {
  rsa: {
    keyGeneration: {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    keyUsages:
      x509.KeyUsageFlags.digitalSignature |
      x509.KeyUsageFlags.nonRepudiation |
      x509.KeyUsageFlags.keyEncipherment |
      x509.KeyUsageFlags.dataEncipherment,
  },
  nistP256: {
    keyGeneration: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
    keyUsages: ECC_KEY_USAGES,
  },
  nistP384: {
    keyGeneration: { name: 'ECDSA', namedCurve: 'P-384', hash: 'SHA-384' },
    keyUsages: ECC_KEY_USAGES,
  },
  curve25519: { keyGeneration: { name: 'Ed25519' }, keyUsages: ECC_KEY_USAGES },
}

/** Parses a DER-encoded X.509 certificate. Throws if the bytes are not a valid certificate. */
export function parseCertificate(der: Uint8Array): x509.X509Certificate {
  return new x509.X509Certificate(der as Uint8Array<ArrayBuffer>)
}

/**
 * Splits a certificate chain into its DER-encoded certificates, the leaf first.
 *
 * Peers may append the issuer certificates to their ApplicationInstanceCertificate; the length
 * in each DER header tells where the next one starts (OPC 10000-6 §6.7.2.3, Table 58).
 *
 * @throws If the bytes are not a sequence of DER structures.
 */
export function splitCertificateChain(chain: Uint8Array): [Uint8Array, ...Uint8Array[]] {
  const certificates: Uint8Array[] = []
  let offset = 0
  while (offset < chain.length) {
    const length = readDerSequenceLength(chain.subarray(offset))
    certificates.push(chain.slice(offset, offset + length))
    offset += length
  }
  const [leaf, ...issuers] = certificates
  if (!leaf) {
    throw new Error('No certificate given.')
  }
  return [leaf, ...issuers]
}

/** Returns the total length of the DER SEQUENCE at the start of `data`, including its header. */
function readDerSequenceLength(data: Uint8Array): number {
  const DER_SEQUENCE_TAG = 0x30
  const LONG_FORM_FLAG = 0x80
  const MAX_LENGTH_BYTES = 3

  const firstLengthByte = data[1]
  if (data[0] !== DER_SEQUENCE_TAG || firstLengthByte === undefined) {
    throw new Error('Certificate is not a DER sequence.')
  }
  let headerLength = 2
  let contentLength = firstLengthByte
  if (firstLengthByte >= LONG_FORM_FLAG) {
    const lengthByteCount = firstLengthByte - LONG_FORM_FLAG
    if (lengthByteCount === 0 || lengthByteCount > MAX_LENGTH_BYTES) {
      throw new Error('Certificate has an unsupported DER length.')
    }
    headerLength += lengthByteCount
    contentLength = data.subarray(2, headerLength).reduce((value, byte) => value * 256 + byte, 0)
  }
  if (headerLength + contentLength > data.length) {
    throw new Error('Certificate is truncated.')
  }
  return headerLength + contentLength
}

/**
 * Returns the thumbprint of a certificate, which is the hash of its DER encoding.
 *
 * @param hash - Default: SHA-1, which identifies certificates on the wire with every SecurityPolicy
 *   (OPC 10000-6 §6.7.2.3, Table 58).
 */
export async function getThumbprint(
  certificateDer: Uint8Array,
  hash: 'SHA-1' | 'SHA-256' | 'SHA-384' = 'SHA-1',
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest(hash, certificateDer as Uint8Array<ArrayBuffer>),
  )
}

/** Returns the DER encoding of a parsed certificate. */
export function certificateToDer(cert: x509.X509Certificate): Uint8Array {
  return new Uint8Array(cert.rawData)
}

function bufferToHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Returns the lowercase-hex SHA-1 thumbprint of a certificate, used as its store identifier. */
export async function getThumbprintHex(cert: x509.X509Certificate): Promise<string> {
  return bufferToHex(await cert.getThumbprint())
}

/** Checks whether `cert` is outside its `notBefore`/`notAfter` validity window. */
export function isCertificateExpired(cert: x509.X509Certificate, at: Date = new Date()): boolean {
  return at < cert.notBefore || at > cert.notAfter
}

/** Checks whether the certificate's SubjectAlternativeName contains `applicationUri` as a URI entry. */
export function certificateMatchesApplicationUri(cert: x509.X509Certificate, applicationUri: string): boolean {
  const san = cert.getExtension(x509.SubjectAlternativeNameExtension)
  if (!san) return false
  return san.names.items.some((entry) => entry.type === 'url' && entry.value === applicationUri)
}

/**
 * Checks whether the certificate was issued for `hostName`, a DNS name or an IP address. IPv6
 * addresses may be enclosed in brackets, as in `URL.hostname`.
 */
export function certificateMatchesHostName(cert: x509.X509Certificate, hostName: string): boolean {
  const san = cert.getExtension(x509.SubjectAlternativeNameExtension)
  const expected = hostName.toLowerCase().replace(/^\[|\]$/g, '')
  return (san?.names.items ?? []).some(
    (entry) => (entry.type === 'dns' || entry.type === 'ip') && entry.value.toLowerCase() === expected,
  )
}

/** Recovers the subject fields used to (re-)generate a certificate, for use by `renewOwn()`. */
export function extractSubjectFromCertificate(cert: x509.X509Certificate): CertificateSubject {
  const commonName = cert.subjectName.getField('CN')[0] ?? ''
  const organization = cert.subjectName.getField('O')[0]
  const san = cert.getExtension(x509.SubjectAlternativeNameExtension)
  const applicationUri = san?.names.items.find((entry) => entry.type === 'url')?.value ?? ''
  const dnsNames = san?.names.items.filter((entry) => entry.type === 'dns').map((entry) => entry.value)

  return {
    applicationUri,
    commonName,
    organization,
    dnsNames: dnsNames && dnsNames.length > 0 ? dnsNames : undefined,
  }
}

function randomSerialNumberHex(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  // Clear the high bit of the first byte so the value is never misread as a
  // negative ASN.1 INTEGER.
  bytes[0] &= 0x7f
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Generates a self-signed OPC UA application instance certificate + key pair
 * (OPC 10000-6 §6.2). Used by both `FileSystemCertificateStore.generateOwn` and
 * `IndexedDbCertificateStore.generateOwn` so the generation logic exists once.
 *
 * @param keyType - Kind of the key. Default: RSA with 2048 bits.
 */
export async function generateSelfSignedCertificate(
  subject: CertificateSubject,
  keyType: CertificateKeyType = 'rsa',
): Promise<{ certificateDer: Uint8Array; keyPair: CryptoKeyPair }> {
  const { keyGeneration, keyUsages } = KEY_PARAMETERS[keyType]
  const keyPair = (await crypto.subtle.generateKey(keyGeneration, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair

  const validityDays = subject.validityDays ?? 365
  const notBefore = new Date()
  const notAfter = new Date(notBefore.getTime() + validityDays * 24 * 60 * 60 * 1000)

  const sanEntries: x509.JsonGeneralNames = [
    { type: 'url', value: subject.applicationUri },
    ...(subject.dnsNames ?? []).map((dns) => ({ type: 'dns' as const, value: dns })),
  ]

  const name = subject.organization
    ? `CN=${subject.commonName}, O=${subject.organization}`
    : `CN=${subject.commonName}`

  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerialNumberHex(),
    name,
    notBefore,
    notAfter,
    // Ed25519 needs no further parameters, which the type of the library does not know.
    signingAlgorithm: keyGeneration as EcdsaParams,
    keys: keyPair,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      // Self-signed certificates also need keyCertSign (OPC 10000-6 §6.2.2, Table 50).
      new x509.KeyUsagesExtension(keyUsages | x509.KeyUsageFlags.keyCertSign, true),
      new x509.ExtendedKeyUsageExtension(
        [x509.ExtendedKeyUsage.clientAuth, x509.ExtendedKeyUsage.serverAuth],
        false,
      ),
      await x509.SubjectKeyIdentifierExtension.create(keyPair.publicKey),
      new x509.SubjectAlternativeNameExtension(sanEntries),
    ],
  })

  return { certificateDer: certificateToDer(cert), keyPair }
}

/** Exports a private key as PKCS#8 DER bytes (e.g. for writing to `pki/own/private`). */
export async function exportPrivateKeyPkcs8(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey('pkcs8', key))
}

/**
 * Builds a certification path from `leaf` towards a certificate in `trusted`
 * (OPC 10000-6 §6.2 step 3). A leaf that is itself present in `trusted` (e.g. a
 * self-signed peer certificate added directly via `addTrusted`) is anchored
 * without further chain building.
 */
export async function buildCertificateChain(
  leaf: x509.X509Certificate,
  trusted: x509.X509Certificate[],
): Promise<{ chain: x509.X509Certificate[]; anchored: boolean }> {
  const leafThumbprint = await getThumbprintHex(leaf)
  const trustedThumbprints = await Promise.all(trusted.map((cert) => getThumbprintHex(cert)))

  if (trustedThumbprints.includes(leafThumbprint)) {
    return { chain: [leaf], anchored: true }
  }

  const builder = new x509.X509ChainBuilder({ certificates: trusted })
  const chain = Array.from(await builder.build(leaf))

  const top = chain[chain.length - 1]
  if (top && top !== leaf) {
    const topThumbprint = await getThumbprintHex(top)
    const anchored = trustedThumbprints.includes(topThumbprint) && (await top.isSelfSigned())
    return { chain, anchored }
  }

  return { chain, anchored: false }
}

/** Checks whether any certificate in `chain` appears in one of the given CRLs (OPC 10000-6 §6.2 step 4). */
export function isCertificateRevoked(chain: x509.X509Certificate[], crls: x509.X509Crl[]): boolean {
  return chain.some((cert) => crls.some((crl) => crl.findRevoked(cert) !== null))
}

/** Input to {@link validateCertificateChain}. */
export type CertificateValidationInput = {
  certificateDer: Uint8Array
  expectedApplicationUri?: string
  trustedDers: Uint8Array[]
  /** DER-encoded CRLs found under `trusted/crl` and `issuers/crl`. */
  crlDers: Uint8Array[]
  unknownCertificatePolicy: 'reject' | 'trust'
}

/**
 * Implements the full OPC 10000-6 §6.2 certificate validation procedure shared
 * by every `ICertificateStore` implementation.
 */
export async function validateCertificateChain(input: CertificateValidationInput): Promise<CertificateValidationResult> {
  let leaf: x509.X509Certificate
  try {
    leaf = parseCertificate(input.certificateDer)
  } catch {
    return { status: 'rejected', reason: 'Certificate is not a syntactically valid X.509 v3 certificate.' }
  }

  if (input.expectedApplicationUri && !certificateMatchesApplicationUri(leaf, input.expectedApplicationUri)) {
    return {
      status: 'rejected',
      reason: `Certificate SubjectAlternativeName does not contain the expected applicationUri '${input.expectedApplicationUri}'.`,
    }
  }

  const trusted = input.trustedDers.map((der) => parseCertificate(der))
  const { chain, anchored } = await buildCertificateChain(leaf, trusted)

  if (chain.some((cert) => isCertificateExpired(cert))) {
    return { status: 'rejected', reason: 'One or more certificates in the chain have expired.' }
  }

  const crls = input.crlDers
    .map((der) => {
      try {
        return new x509.X509Crl(der as Uint8Array<ArrayBuffer>)
      } catch {
        return null
      }
    })
    .filter((crl): crl is x509.X509Crl => crl !== null)

  if (isCertificateRevoked(chain, crls)) {
    return { status: 'rejected', reason: 'Certificate (or an issuer in its chain) is present in a CRL.' }
  }

  if (!anchored) {
    return input.unknownCertificatePolicy === 'trust'
      ? { status: 'trusted' }
      : { status: 'rejected', reason: 'Certificate chain could not be built to a trusted CA.' }
  }

  return { status: 'trusted' }
}

/**
 * Shared implementation of `ICertificateStore.renewOwn`: re-derives the subject
 * of every own certificate and regenerates it, so this logic is written
 * once instead of being duplicated in every store implementation.
 */
export async function renewOwnCertificates(
  store: Pick<ICertificateStore, 'getOwn' | 'generateOwn'>,
  validityDays?: number,
): Promise<void> {
  let isRenewed = false
  for (const keyType of CERTIFICATE_KEY_TYPES) {
    const current = await store.getOwn(keyType)
    if (current) {
      const subject = extractSubjectFromCertificate(parseCertificate(current.certificate))
      await store.generateOwn({ ...subject, validityDays }, keyType)
      isRenewed = true
    }
  }
  if (!isRenewed) {
    throw new Error('Cannot renew: no own certificate has been generated yet. Call generateOwn() first.')
  }
}
