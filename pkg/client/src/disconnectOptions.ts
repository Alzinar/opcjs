/** Options of `Client.disconnect()`. */
export type DisconnectOptions = {
  /**
   * Drops the connection at once, without telling the server and without waiting for it. Use it if
   * the server does not answer, or if time matters more than a clean end.
   *
   * The Session and its Subscriptions stay on the server until the Session times out, since closing
   * them needs a request, and thus the keys and the socket.
   *
   * Default: `false` — the client closes the Session first, for which it waits up to 5 seconds.
   */
  force?: boolean
}
