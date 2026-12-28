/**
 * Values exchanged with the server that are needed to activate a Session, for the first time or
 * again. All of them are undefined without security.
 */
export type ActivationData = {
  /** ClientNonce of the CreateSession request. */
  readonly clientNonce?: Uint8Array
  /** Last nonce received from the server, which can only be used once. */
  readonly serverNonce?: Uint8Array
  /**
   * Last ephemeral public key received from the server (OPC UA Part 6, Section 6.8.2). It encrypts
   * the secret of one user token.
   */
  readonly serverEphemeralKey?: Uint8Array
}
