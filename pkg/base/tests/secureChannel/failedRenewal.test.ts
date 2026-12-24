/**
 * Renewals without a usable answer. With SecureChannelEnhancements the keys of a token depend on
 * those of the token before (OPC 10000-6 §6.8.1), so both ends have to agree on every exchange.
 */
import { beforeAll, describe, expect, it } from 'vitest'

import {
  exportPrivateKeyPkcs8,
  generateSelfSignedCertificate,
} from '../../src/certificates/certificateCrypto'
import { MessageSecurityModeEnum } from '../../src/schema/enums'
import { ServiceFault } from '../../src/schema/types'
import type { MsgBase } from '../../src/secureChannel/messages/msgBase'
import { ChannelClosedError } from '../../src/secureChannel/pendingRequests'
import { RequestTimeoutError } from '../../src/secureChannel/requestTimeout'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { SecureChannelFacade } from '../../src/secureChannel/secureChannelFacade'
import { ServiceError } from '../../src/secureChannel/serviceError'
import { createApplicationIdentity } from '../../src/security/applicationIdentity'
import type { ApplicationIdentity } from '../../src/security/applicationIdentity'
import { ChannelSecurity } from '../../src/security/channelSecurity'
import { securityPolicyEccNistP256AesGcm } from '../../src/security/securityPoliciesAesGcm'

const TIMEOUT_MS = 30

let identity: ApplicationIdentity

beforeAll(async () => {
  const { certificateDer, keyPair } = await generateSelfSignedCertificate(
    { applicationUri: 'urn:test', commonName: 'test' },
    'nistP256',
  )
  identity = await createApplicationIdentity(
    certificateDer,
    await exportPrivateKeyPkcs8(keyPair.privateKey),
  )
})

/** Creates a channel to a server that answers with a ServiceFault or not at all. */
function createFacade(security: ChannelSecurity, isAnswering: boolean): SecureChannelFacade {
  const incoming = new TransformStream<MsgBase, MsgBase>()
  const outgoing = new TransformStream<MsgBase, MsgBase>()
  const responses = incoming.writable.getWriter()
  const answer = async ({ sequenceHeader }: MsgBase): Promise<void> => {
    if (isAnswering) {
      const response = { header: { msgType: 0 }, sequenceHeader, body: new ServiceFault() }
      await responses.write(response as unknown as MsgBase)
    }
  }
  void outgoing.readable.pipeTo(new WritableStream({ write: answer }))
  const context = new SecureChannelContext('opc.wss://localhost:4840', security)
  return new SecureChannelFacade(context, incoming, outgoing, TIMEOUT_MS)
}

function createChainedSecurity(): ChannelSecurity {
  return new ChannelSecurity(securityPolicyEccNistP256AesGcm, MessageSecurityModeEnum.Sign, {
    local: identity,
    remoteCertificate: identity.certificate,
  })
}

describe('a renewal that the server does not answer', () => {
  it('ends the channel if the next keys depend on it', async () => {
    const facade = createFacade(createChainedSecurity(), false)

    await expect(facade.renewSecurityToken()).rejects.toThrow(RequestTimeoutError)

    expect(facade.isClosed).toBe(true)
    await expect(facade.renewSecurityToken()).rejects.toThrow(ChannelClosedError)
  })

  it('can be repeated if the keys of all tokens are independent', async () => {
    const facade = createFacade(ChannelSecurity.none, false)

    await expect(facade.renewSecurityToken()).rejects.toThrow(RequestTimeoutError)

    expect(facade.isClosed).toBe(false)
  })
})

it('keeps the channel if the server refuses a renewal, as it has not negotiated keys', async () => {
  const facade = createFacade(createChainedSecurity(), true)

  await expect(facade.renewSecurityToken()).rejects.toThrow(ServiceError)

  expect(facade.isClosed).toBe(false)
})
