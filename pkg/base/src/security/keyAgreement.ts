import type { ChunkProtection } from '../cryption/chunkProtection.js'
import type { MessageSecurityModeEnum } from '../schema/enums.js'

/** End of a SecureChannel. */
export type ChannelRole = 'client' | 'server'

/** Negotiation of the keys of one SecurityToken. */
export type TokenKeyExchange = {
  /** Value to send as ClientNonce or ServerNonce; empty without security. */
  readonly nonce: Uint8Array

  /**
   * Derives the keys of the token.
   *
   * @param remoteNonce - Nonce received from the peer.
   * @throws {InvalidPublicKeyError} If the nonce is not a valid public key, for policies that
   *   demand one.
   */
  deriveSecurity(mode: MessageSecurityModeEnum, remoteNonce: Uint8Array): Promise<ChunkProtection>
}

/**
 * Negotiates the keys of all SecurityTokens of one SecureChannel. The keys of a renewed token may
 * depend on those before, so a channel needs its own instance, and has to complete one exchange
 * before the next one.
 */
export type KeyAgreement = {
  /** Starts the negotiation for the first or next token. */
  startExchange(): Promise<TokenKeyExchange>
}
