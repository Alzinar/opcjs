/** Token overlap during renewal (OPC 10000-4 §5.6.2.1, OPC 10000-6 §6.7.4). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChunkSecurity } from '../../src/cryption/chunkSecurity'
import { SecurityTokens } from '../../src/secureChannel/securityTokens'

const LIFETIME_MS = 1000

function token(tokenId: number) {
  return { tokenId, security: ChunkSecurity.none, lifetimeMs: LIFETIME_MS }
}

describe('SecurityTokens', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('cannot send before a token was issued', () => {
    expect(() => new SecurityTokens('client').getForSending()).toThrow('not open')
  })

  it('makes a client send with the new token at once, but still accept the old one', () => {
    const tokens = new SecurityTokens('client')
    tokens.add(token(1))
    tokens.add(token(2))

    expect(tokens.getForSending().tokenId).toBe(2)
    expect(tokens.getForReceiving(1).tokenId).toBe(1)
  })

  it('makes a server send with the old token until the client used the new one', () => {
    const tokens = new SecurityTokens('server')
    tokens.add(token(1))
    tokens.add(token(2))
    expect(tokens.getForSending().tokenId).toBe(1)

    tokens.confirmUse(2)

    expect(tokens.getForSending().tokenId).toBe(2)
    expect(() => tokens.getForReceiving(1)).toThrow('unknown or expired')
  })

  it('makes a server switch to the new token when the old one expires', () => {
    const tokens = new SecurityTokens('server')
    tokens.add(token(1))
    vi.advanceTimersByTime(LIFETIME_MS * 0.75)
    tokens.add(token(2))
    vi.advanceTimersByTime(LIFETIME_MS * 0.25)

    expect(tokens.getForSending().tokenId).toBe(2)
  })

  it.each(['client', 'server'] as const)(
    'makes a %s accept every valid token after two renewals without traffic',
    (role) => {
      const tokens = new SecurityTokens(role)
      tokens.add(token(1))
      vi.advanceTimersByTime(LIFETIME_MS * 0.75)
      tokens.add(token(2))
      vi.advanceTimersByTime(LIFETIME_MS * 0.75)
      tokens.add(token(3))

      // Token 1 has expired. The peer may still have messages with token 2 under way.
      expect(tokens.getForReceiving(2).tokenId).toBe(2)
      expect(tokens.getForReceiving(3).tokenId).toBe(3)
      expect(() => tokens.getForReceiving(1)).toThrow('unknown or expired')
      expect(tokens.getForSending().tokenId).toBe(role === 'client' ? 3 : 2)
    },
  )

  it('keeps a limited number of unused tokens', () => {
    const tokens = new SecurityTokens('server')
    for (let tokenId = 1; tokenId <= 20; tokenId++) {
      tokens.add(token(tokenId))
    }

    expect(() => tokens.getForReceiving(12)).toThrow('unknown or expired')
    expect(tokens.getForReceiving(13).tokenId).toBe(13)
  })

  it('accepts expired tokens for another 25 % of the lifetime on clients only', () => {
    const client = new SecurityTokens('client')
    const server = new SecurityTokens('server')
    client.add(token(1))
    server.add(token(1))

    vi.advanceTimersByTime(LIFETIME_MS)
    expect(client.getForReceiving(1).tokenId).toBe(1)
    expect(() => server.getForReceiving(1)).toThrow('unknown or expired')

    vi.advanceTimersByTime(LIFETIME_MS * 0.25)
    expect(() => client.getForReceiving(1)).toThrow('unknown or expired')
  })
})
