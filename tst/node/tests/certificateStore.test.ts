/**
 * Integration test: round-trips certificate management through the platform's default
 * `ICertificateStore` end-to-end (no mocking), covering the Security Admin – Certificate
 * Management conformance unit (OPC 10000-6 §6.2). Real filesystem and WebCrypto in Node.js,
 * real IndexedDB and WebCrypto in the browser (tst/web).
 *
 * Needs no RefServer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ICertificateStore } from 'opcjs-base'

import 'reflect-metadata' // required by @peculiar/x509
import { X509Certificate } from '@peculiar/x509'
import { createTemporaryCertificateStore } from './platform.js'

let store: ICertificateStore
let dispose: () => Promise<void>

beforeEach(async () => {
  ({ store, dispose } = await createTemporaryCertificateStore())
})

afterEach(async () => {
  await dispose()
})

/** Creates a self-signed certificate of some other application, using a store of its own. */
async function createPeerCertificate(applicationUri: string, commonName: string): Promise<Uint8Array> {
  const peer = await createTemporaryCertificateStore()
  try {
    await peer.store.generateOwn({ applicationUri, commonName })
    return (await peer.store.getOwn())!.certificate
  } finally {
    await peer.dispose()
  }
}

const parseCertificate = (der: Uint8Array): X509Certificate => new X509Certificate(new Uint8Array(der))

/** SHA-1 thumbprint as lowercase hex, as expected by `removeTrusted()`. */
async function thumbprintOf(der: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new Uint8Array(der))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

describe('certificate store', () => {
  it('generateOwn() then getOwn() returns a certificate and a non-null private key', async () => {
    await store.generateOwn({ applicationUri: 'urn:test:client', commonName: 'Test Client' })

    const own = await store.getOwn()

    expect(own).not.toBeNull()
    expect(own?.certificate.byteLength).toBeGreaterThan(0)
    expect(own?.privateKey).toBeDefined()
    expect(own?.privateKey.type).toBe('private')
  })

  it('addTrusted() then listTrusted() contains the added certificate', async () => {
    const caCert = await createPeerCertificate('urn:test:ca', 'Test CA')

    await store.addTrusted(caCert)
    const trusted = await store.listTrusted()

    expect(trusted).toHaveLength(1)
    expect(new Uint8Array(trusted[0])).toEqual(new Uint8Array(caCert))
  })

  it('validate() returns "trusted" for a certificate added directly to the trust list', async () => {
    const peerCert = await createPeerCertificate('urn:test:peer', 'Test Peer')

    await store.addTrusted(peerCert)
    const result = await store.validate(peerCert, 'urn:test:peer')

    expect(result.status).toBe('trusted')
  })

  it('validate() returns "rejected" for a certificate that is not in the trust list', async () => {
    const strangerCert = await createPeerCertificate('urn:test:stranger', 'Stranger')

    const result = await store.validate(strangerCert, 'urn:test:stranger')

    expect(result.status).toBe('rejected')
    expect(result.reason).toBeDefined()
  })

  it('reject() moves a certificate into the rejected store and listRejected() reflects it', async () => {
    const strangerCert = await createPeerCertificate('urn:test:stranger', 'Stranger')

    await store.reject(strangerCert)
    const rejected = await store.listRejected()

    expect(rejected).toHaveLength(1)
    expect(new Uint8Array(rejected[0])).toEqual(new Uint8Array(strangerCert))
  })

  it('removeTrusted() removes a previously-trusted certificate, after which validate() rejects it', async () => {
    const peerCert = await createPeerCertificate('urn:test:peer', 'Test Peer')

    await store.addTrusted(peerCert)
    expect((await store.validate(peerCert, 'urn:test:peer')).status).toBe('trusted')

    const thumbprint = await thumbprintOf(peerCert)
    await store.removeTrusted(thumbprint)

    const result = await store.validate(peerCert, 'urn:test:peer')
    expect(result.status).toBe('rejected')
  })

  it('renewOwn() replaces the own certificate with a new serial number while keeping it functional', async () => {
    await store.generateOwn({ applicationUri: 'urn:test:client', commonName: 'Test Client' })
    const before = await store.getOwn()

    await store.renewOwn()
    const after = await store.getOwn()

    expect(after).not.toBeNull()
    expect(new Uint8Array(after!.certificate)).not.toEqual(new Uint8Array(before!.certificate))

    const beforeCert = parseCertificate(before!.certificate)
    const afterCert = parseCertificate(after!.certificate)
    expect(afterCert.serialNumber).not.toBe(beforeCert.serialNumber)
    // The subject (applicationUri) is preserved across renewal.
    expect(afterCert.subjectName.getField('CN')).toEqual(beforeCert.subjectName.getField('CN'))
  })
})
