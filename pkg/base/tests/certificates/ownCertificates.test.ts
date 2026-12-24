/** Own certificates with every kind of key (OPC 10000-6 §6.2.2, Table 50 and §6.8.1). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import 'reflect-metadata' // required by @peculiar/x509
import { KeyUsageFlags, KeyUsagesExtension } from '@peculiar/x509'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { parseCertificate } from '../../src/certificates/certificateCrypto'
import {
  CERTIFICATE_KEY_TYPES,
  getCertificateKeyType,
} from '../../src/certificates/certificateKeyType'
import { FileSystemCertificateStore } from '../../src/certificates/fileSystemCertificateStore'
import type { ICertificateStore } from '../../src/certificates/iCertificateStore'
import { loadApplicationIdentity } from '../../src/security/applicationIdentity'
import { SECURITY_POLICIES } from '../../src/security/securityPolicies'

const SUBJECT = { applicationUri: 'urn:test', commonName: 'test' }

let directory: string
let store: ICertificateStore

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'opcjs-base-test-'))
  store = new FileSystemCertificateStore(directory)
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

async function getCertificate(keyType: (typeof CERTIFICATE_KEY_TYPES)[number]): Promise<Uint8Array> {
  return (await store.getOwn(keyType))!.certificate
}

describe.each(CERTIFICATE_KEY_TYPES)('an own certificate of the type %s', (keyType) => {
  it('has the key and the key usages that OPC UA demands', async () => {
    await store.generateOwn(SUBJECT, keyType)

    const certificate = parseCertificate(await getCertificate(keyType))

    expect(getCertificateKeyType(certificate)).toBe(keyType)
    const usages = certificate.getExtension(KeyUsagesExtension)!.usages
    // Self-signed certificates also sign themselves.
    const common = KeyUsageFlags.digitalSignature | KeyUsageFlags.keyCertSign
    const rsaOnly =
      KeyUsageFlags.nonRepudiation | KeyUsageFlags.keyEncipherment | KeyUsageFlags.dataEncipherment
    expect(usages & common).toBe(common)
    if (keyType === 'rsa') {
      expect(usages & rsaOnly).toBe(rsaOnly)
    }
  })

  it('is usable for the policies with this kind of key only', async () => {
    await store.generateOwn(SUBJECT, keyType)
    const identity = (await loadApplicationIdentity(store, keyType))!

    for (const policy of SECURITY_POLICIES) {
      if (policy.certificateKeyType) {
        expect(policy.isIdentityUsable(identity)).toBe(policy.certificateKeyType === keyType)
      }
    }
  })
})

describe('certificates with several kinds of keys', () => {
  it('are stored side by side, with RSA as default', async () => {
    await store.generateOwn(SUBJECT)
    const rsa = await getCertificate('rsa')
    expect(await store.getOwn('nistP256')).toBeNull()

    await store.generateOwn(SUBJECT, 'nistP256')

    expect((await store.getOwn())!.certificate).toEqual(rsa)
    expect(await getCertificate('nistP256')).not.toEqual(rsa)
  })

  it('are all renewed with the same kind of key', async () => {
    await store.generateOwn(SUBJECT, 'nistP256')
    await store.generateOwn(SUBJECT, 'curve25519')
    const before = [await getCertificate('nistP256'), await getCertificate('curve25519')]

    await store.renewOwn()

    const after = [await getCertificate('nistP256'), await getCertificate('curve25519')]
    expect(after[0]).not.toEqual(before[0])
    expect(after[1]).not.toEqual(before[1])
    expect(after.map((der) => getCertificateKeyType(parseCertificate(der)))).toEqual([
      'nistP256',
      'curve25519',
    ])
    expect(await store.getOwn('rsa')).toBeNull()
  })

  it('are not mixed up by stores that ignore the requested kind', async () => {
    await store.generateOwn(SUBJECT)
    const simpleStore: ICertificateStore = Object.assign(
      Object.create(store) as ICertificateStore,
      { getOwn: () => store.getOwn() },
    )

    expect(await loadApplicationIdentity(simpleStore, 'nistP256')).toBeUndefined()
    expect(await loadApplicationIdentity(simpleStore)).toBeDefined()
  })
})
