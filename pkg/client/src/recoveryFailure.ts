import { getLogger } from 'opcjs-base'

/** Something that the client does not restore on its own any more. */
export type RecoveryFailure =
  | {
      /** The client has stopped reconnecting. */
      affected: 'connection'
      error: Error
    }
  | {
      /** The connection works, or will be restored, but these subscriptions are gone. */
      affected: 'subscriptions'
      /** `Subscription.subscriptionId` of each of them. */
      subscriptionIds: number[]
      error: Error
    }

/**
 * Tells the application about a {@link RecoveryFailure}. It does so a moment later, when the client
 * has finished what it was doing, so that the application can use the client at once.
 */
export class RecoveryFailureReporter {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()

  report(failure: RecoveryFailure): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      this.deliver(failure)
    }, 0)
    this.timers.add(timer)
  }

  /** Drops the reports the application has not received yet. */
  cancel(): void {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }

  private deliver(failure: RecoveryFailure): void {
    const callback = this.getCallback()
    if (callback) {
      callApplication('onRecoveryFailed', () => callback(failure))
      return
    }
    const lost =
      failure.affected === 'connection'
        ? 'The client does not reconnect any more'
        : `Subscriptions ${failure.subscriptionIds.join(', ')} are lost`
    getLogger('Client').error(`${lost}. Set onRecoveryFailed to react to this.`, failure.error)
  }

  /** @param getCallback - Returns the current callback of the application, if there is one. */
  constructor(
    private readonly getCallback: () => ((failure: RecoveryFailure) => void) | undefined,
  ) {}
}

/** Calls code of the application, whose errors must not affect the client. */
export function callApplication(name: string, callback: () => void): void {
  try {
    callback()
  } catch (error) {
    getLogger('Client').error(`${name} failed:`, error)
  }
}
