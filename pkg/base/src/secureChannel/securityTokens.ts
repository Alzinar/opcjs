import type { ChunkProtection } from '../cryption/chunkProtection.js'
import { StatusCode } from '../types/statusCode.js'

import { SecureChannelError } from './secureChannelError.js'

/** A SecurityToken with the security of the messages sent under it. */
export type SecurityToken = {
  tokenId: number
  security: ChunkProtection
  /** Lifetime in milliseconds, starting when the token is added. */
  lifetimeMs: number
}

type StoredToken = SecurityToken & { expiresAt: number }

/** Clients accept an expired token for another 25 % of its lifetime (OPC 10000-4 §5.6.2.1). */
const CLIENT_LIFETIME_FACTOR = 1.25

/** Bounds the memory a peer can occupy by renewing without ever using the new tokens. */
const MAX_TOKENS = 8

/**
 * SecurityTokens of one SecureChannel, with the overlap needed while a token is renewed
 * (OPC 10000-4 §5.6.2.1, OPC 10000-6 §6.7.4):
 *
 * - A client sends with a new token at once. A server keeps the old one until it receives a
 *   message secured with the new one, or the old one expires.
 * - Both accept the old token until they receive a message secured with the new one.
 */
export class SecurityTokens {
  /** Accepted tokens, oldest first. */
  private tokens: StoredToken[] = []

  /** Adds the token of an OpenSecureChannel response. */
  add(token: SecurityToken): void {
    const lifetimeFactor = this.role === 'client' ? CLIENT_LIFETIME_FACTOR : 1
    const now = Date.now()
    // Tokens in between must be kept: the peer may have used them in messages still under way.
    const valid = this.tokens.filter((candidate) => candidate.expiresAt > now)
    this.tokens = [
      ...valid.slice(1 - MAX_TOKENS),
      { ...token, expiresAt: now + token.lifetimeMs * lifetimeFactor },
    ]
  }

  /**
   * Token for outgoing messages.
   *
   * @throws {SecureChannelError} If no token was issued yet.
   */
  getForSending(): SecurityToken {
    const newest = this.tokens[this.tokens.length - 1]
    if (!newest) {
      throw new SecureChannelError(
        'The SecureChannel is not open.',
        StatusCode.BadSecureChannelClosed,
      )
    }
    if (this.role === 'client') {
      return newest
    }
    const now = Date.now()
    return this.tokens.find((candidate) => candidate.expiresAt > now) ?? newest
  }

  /**
   * Token of an incoming message.
   *
   * @throws {SecureChannelError} If the token is unknown or expired.
   */
  getForReceiving(tokenId: number): SecurityToken {
    const token = this.tokens.find((candidate) => candidate.tokenId === tokenId)
    if (!token || token.expiresAt <= Date.now()) {
      throw new SecureChannelError(
        'The SecurityToken is unknown or expired.',
        StatusCode.BadSecureChannelTokenUnknown,
      )
    }
    return token
  }

  /** Drops the tokens older than `tokenId`. Call it once a message with this token was verified. */
  confirmUse(tokenId: number): void {
    const index = this.tokens.findIndex((candidate) => candidate.tokenId === tokenId)
    this.tokens = this.tokens.slice(Math.max(index, 0))
  }

  /** Drops all tokens, and with them the keys of the channel. */
  clear(): void {
    this.tokens = []
  }

  constructor(private readonly role: 'client' | 'server') {}
}
