/** Several processes that use the same certificate store directory at the same time. */
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FileSystemCertificateStore } from '../../src/certificates/fileSystemCertificateStore'
import type { OwnCertificate } from '../../src/certificates/iCertificateStore'
import { ed25519 } from '../../src/cryption/signatureAlgorithms'

const SUBJECT = { applicationUri: 'urn:test', commonName: 'test' }
const KEY_TYPE = 'curve25519'
const DATA = Uint8Array.of(1, 2, 3)

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'opcjs-base-test-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** Every process has a store object of its own. */
function openStore(): FileSystemCertificateStore {
  return new FileSystemCertificateStore(directory)
}

async function isMatching({ certificate, privateKey }: OwnCertificate): Promise<boolean> {
  const signature = await ed25519.sign(privateKey, DATA)
  return ed25519.verify(await ed25519.importPublicKey(certificate), DATA, signature)
}

describe('a certificate store shared by several processes', () => {
  it('keeps the certificate and its key together if all generate one at once', async () => {
    for (let round = 0; round < 20; round++) {
      await Promise.all(
        Array.from({ length: 5 }, () => openStore().generateOwn(SUBJECT, KEY_TYPE)),
      )
      const own = (await openStore().getOwn(KEY_TYPE))!
      expect(await isMatching(own)).toBe(true)
    }
  })

  it('returns a matching pair while another process replaces it', async () => {
    await openStore().generateOwn(SUBJECT, KEY_TYPE)
    let isReplacing = true
    const replacing = (async () => {
      for (let round = 0; round < 50; round++) await openStore().generateOwn(SUBJECT, KEY_TYPE)
    })().finally(() => {
      isReplacing = false
    })

    while (isReplacing) {
      const own = (await openStore().getOwn(KEY_TYPE))!
      expect(await isMatching(own)).toBe(true)
    }
    await replacing
  })

  it('leaves no temporary files behind', async () => {
    await Promise.all([1, 2, 3].map(() => openStore().generateOwn(SUBJECT, KEY_TYPE)))

    expect(await readdir(path.join(directory, 'own', 'certs'))).toEqual(['own-curve25519.der'])
    expect(await readdir(path.join(directory, 'own', 'private'))).toEqual(['own-curve25519.key'])
  })

  it('ignores the lock of a process that has crashed', async () => {
    const lock = path.join(directory, 'own', 'private', 'own-curve25519.lock')
    await mkdir(path.dirname(lock), { recursive: true })
    await writeFile(lock, '')
    const anHourAgo = new Date(Date.now() - 3_600_000)
    await utimes(lock, anHourAgo, anHourAgo)

    await openStore().generateOwn(SUBJECT, KEY_TYPE)

    expect(await openStore().getOwn(KEY_TYPE)).not.toBeNull()
  })

  it('reports a key that does not belong to the certificate', async () => {
    const keyFile = path.join(directory, 'own', 'private', 'own-curve25519.key')
    await openStore().generateOwn(SUBJECT, KEY_TYPE)
    const oldKey = await readFile(keyFile)
    await openStore().generateOwn(SUBJECT, KEY_TYPE)
    await writeFile(keyFile, oldKey)

    await expect(openStore().getOwn(KEY_TYPE)).rejects.toThrow('do not belong together')
  })
})
