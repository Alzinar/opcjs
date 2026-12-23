import { getLogger } from 'opcjs-base'

import { HelloRejectedError } from './helloRejectedError.js'

/** How many Hello messages in a row the server may reject before the client gives up. */
export const MAX_HELLO_REJECTIONS = 10

/** Delay before the next attempt, so that the client does not overload a busy server, in ms. */
export const HELLO_RETRY_DELAY_MS = 2_000

/**
 * Decides how often the client tries to open a connection, from `connect()` to `disconnect()`.
 *
 * Only an attempt that ends with a {@link HelloRejectedError} is repeated, and only those count. A
 * connection that was accepted resets the count. After {@link MAX_HELLO_REJECTIONS} rejections in a
 * row, or after {@link stop}, all current and later attempts fail with the {@link stopReason}.
 *
 * {@link abort} also ends the cleaning up that may follow, which waits for the server otherwise.
 */
export class ConnectionAttempts {
  private rejectionCount = 0
  private reason: Error | undefined
  private aborted = false
  /** Called by {@link stop} and {@link abort}. */
  private readonly stopListeners = new Set<() => void>()
  /** Called by {@link abort}. */
  private readonly abortListeners = new Set<() => void>()

  /** Why no more attempts are made; `undefined` as long as they are. */
  get stopReason(): Error | undefined {
    return this.reason
  }

  /** Whether nothing may wait for the server any more, not even to close the connection. */
  get isAborted(): boolean {
    return this.aborted
  }

  /** Calls `attempt` until the server accepts the connection. */
  async run<T>(attempt: () => Promise<T>): Promise<T> {
    for (;;) {
      this.throwIfStopped()
      try {
        const connection = await attempt()
        this.rejectionCount = 0
        return connection
      } catch (error) {
        if (!(error instanceof HelloRejectedError)) throw error
        this.countRejection(error)
      }
      await this.waitForRetry()
    }
  }

  /**
   * Waits for a part of the connection to be established. After {@link stop} it only waits for
   * another `extraTimeMs` and then fails with the {@link stopReason}, since a server may never
   * answer. After {@link abort} it fails at once. The caller has to close what `operation` was using.
   */
  async waitFor<T>(operation: Promise<T>, extraTimeMs = 0): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onStop = (): void => undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      onStop = () => {
        if (extraTimeMs === 0 || this.aborted) reject(this.reason)
        else timer ??= setTimeout(() => reject(this.reason), extraTimeMs)
      }
    })
    this.stopListeners.add(onStop)
    if (this.reason) onStop()
    try {
      return await Promise.race([operation, stopped])
    } finally {
      this.stopListeners.delete(onStop)
      clearTimeout(timer)
    }
  }

  /** Ends all runs, including those that wait for their next attempt. */
  stop(reason: Error): void {
    this.reason = reason
    for (const onStop of [...this.stopListeners]) onStop()
  }

  /** Like {@link stop}, but for everything that is still under way after it as well. */
  abort(reason: Error): void {
    this.aborted = true
    this.stop(reason)
    for (const onAbort of [...this.abortListeners]) onAbort()
    this.abortListeners.clear()
  }

  /**
   * Calls `listener` on {@link abort}, or at once if that has happened already.
   *
   * @returns Removes the listener.
   */
  onAbort(listener: () => void): () => void {
    if (this.aborted) {
      listener()
      return () => undefined
    }
    this.abortListeners.add(listener)
    return () => this.abortListeners.delete(listener)
  }

  /** Throws the {@link stopReason}, if there is one. */
  throwIfStopped(): void {
    if (this.reason) throw this.reason
  }

  private countRejection(error: HelloRejectedError): void {
    this.rejectionCount++
    getLogger('ConnectionAttempts').warn(
      `Connection attempt ${this.rejectionCount} of ${MAX_HELLO_REJECTIONS} rejected: ${error.message}`,
    )
    if (this.rejectionCount >= MAX_HELLO_REJECTIONS && !this.reason) {
      this.stop(
        new HelloRejectedError(
          `The server rejected the connection ${MAX_HELLO_REJECTIONS} times. ${error.message}`,
          error.statusCode,
        ),
      )
    }
  }

  private async waitForRetry(): Promise<void> {
    if (this.reason) return
    await new Promise<void>((resolve) => {
      const wakeUp = (): void => {
        clearTimeout(timer)
        this.stopListeners.delete(wakeUp)
        resolve()
      }
      const timer = setTimeout(wakeUp, HELLO_RETRY_DELAY_MS)
      this.stopListeners.add(wakeUp)
    })
  }
}
