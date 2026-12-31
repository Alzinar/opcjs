/** disconnect() is final: a reconnect that is pending or under way must not open a new session. */
import type { ICertificateStore } from 'opcjs-base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Client } from '../src/client.js'
import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import { UserIdentity } from '../src/userIdentity.js'

/** Private members used by these tests. */
type ClientInternals = {
  openSessionChannel: () => Promise<unknown>
  computeReconnectDelayMs: () => Promise<number>
  handleServerShutdownDetected: () => void
  reconnectAndReactivate: () => Promise<void>
}

function createClient(): { client: Client; internals: ClientInternals } {
  const configuration = ConfigurationClient.getSimple('test', 'test')
  // Without one, the client would create its default store in the file system, with a new private key.
  configuration.securityConfiguration = { certificateStore: {} as ICertificateStore }
  const client = new Client('opc.wss://test', configuration, UserIdentity.newAnonymous())
  return { client, internals: client as unknown as ClientInternals }
}

describe('Client.disconnect()', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('cancels the reconnect scheduled after a server shutdown', async () => {
    const { client, internals } = createClient()
    internals.computeReconnectDelayMs = async () => 1000
    internals.openSessionChannel = vi.fn()

    internals.handleServerShutdownDetected()
    await vi.advanceTimersByTimeAsync(500)
    await client.disconnect()
    await vi.advanceTimersByTimeAsync(5000)

    expect(internals.openSessionChannel).not.toHaveBeenCalled()
  })

  it('closes a channel that is opened by a reconnect already under way', async () => {
    const { client, internals } = createClient()
    const channel = { sc: { close: vi.fn() }, transport: { close: vi.fn() } }
    let finishOpening: (value: unknown) => void = () => undefined
    internals.openSessionChannel = () =>
      new Promise((resolve) => {
        finishOpening = resolve
      })

    const reconnect = internals.reconnectAndReactivate()
    await vi.advanceTimersByTimeAsync(0)
    await client.disconnect()
    finishOpening(channel)

    await expect(reconnect).rejects.toThrow('disconnected')
    expect(channel.sc.close).toHaveBeenCalled()
    expect(channel.transport.close).toHaveBeenCalled()
  })
})
