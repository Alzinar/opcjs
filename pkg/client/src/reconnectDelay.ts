/**
 * Decides how long the client waits before it reconnects on its own. The delay doubles with every
 * attempt that fails, so that a server that is overloaded or gone is not flooded.
 *
 * It starts over after a connection that lasted at least as long as the last delay. A server that
 * accepts every connection and then ends it is therefore contacted less and less often as well.
 */
export class ReconnectDelay {
  /** Delay before the last attempt; 0 as long as none has failed. */
  private currentMs = 0
  private connectedAt = 0

  /** Has to be called whenever the client has a new connection. */
  start(): void {
    this.connectedAt = Date.now()
  }

  /** Delay before the first attempt after a connection was lost. */
  afterLoss(): number {
    const lifetimeMs = Date.now() - this.connectedAt
    if (lifetimeMs < Math.max(this.currentMs, this.getMinimum())) return this.afterFailure()
    this.currentMs = 0
    return 0
  }

  /** Delay after an attempt that failed. */
  afterFailure(): number {
    const maximumMs = Math.max(this.limits.maxReconnectDelayMs, this.getMinimum())
    this.currentMs = Math.min(Math.max(this.currentMs * 2, this.getMinimum()), maximumMs)
    return this.currentMs
  }

  /** With 0, a server that refuses at once would be contacted without any pause. */
  private getMinimum(): number {
    return Math.max(this.limits.minReconnectDelayMs, 1)
  }

  constructor(
    private readonly limits: { minReconnectDelayMs: number; maxReconnectDelayMs: number },
  ) {}
}
