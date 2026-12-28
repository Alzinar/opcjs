import { getLogger } from 'opcjs-base'
import type { ILogger } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'

type FailedLogins = { count: number; expiresAt: number }

/**
 * Locks out clients whose logins fail repeatedly, to protect passwords from being guessed (OPC UA
 * Part 4 §5.7.3.1 and §7.40.2.1).
 *
 * A successful login does not clear the failures. Otherwise, somebody with an account of their own
 * could guess the passwords of others without limit. Failures are forgotten when there was no
 * further one during the lockout time.
 */
export class LoginLimiter {
  private readonly logger: ILogger = getLogger('security.LoginLimiter')
  private readonly failedLogins = new Map<string, FailedLogins>()
  /** Settles when the last login of a client has been checked. */
  private readonly lastChecks = new Map<string, Promise<unknown>>()

  /**
   * Checks a login, one after the other for each client, so that nobody can start many of them
   * before the first one has failed.
   *
   * @param client - Identifies the client, e.g. by its certificate or address.
   * @param check - Performs the login. It fails if this throws.
   * @param isFailure - Whether an error counts as failed login of the client.
   * @throws The error of `check`, or `createLockedError()` if the client is locked out.
   */
  async run<T>(
    client: string,
    check: () => Promise<T>,
    isFailure: (error: unknown) => boolean,
    createLockedError: () => Error,
  ): Promise<T> {
    const previous = this.lastChecks.get(client) ?? Promise.resolve()
    const current = previous.then(async () => {
      if (this.isLocked(client)) throw createLockedError()
      try {
        return await check()
      } catch (error) {
        if (isFailure(error)) this.addFailure(client)
        throw error
      }
    })
    const settled = current.catch(() => undefined)
    this.lastChecks.set(client, settled)
    try {
      return await current
    } finally {
      if (this.lastChecks.get(client) === settled) this.lastChecks.delete(client)
    }
  }

  private isLocked(client: string): boolean {
    const failures = this.failedLogins.get(client)
    return (
      failures !== undefined &&
      failures.count >= this.config.maxFailedLogins &&
      failures.expiresAt > Date.now()
    )
  }

  private addFailure(client: string): void {
    const now = Date.now()
    // Keeps the map small without a timer.
    for (const [key, { expiresAt }] of this.failedLogins) {
      if (expiresAt <= now) this.failedLogins.delete(key)
    }
    const count = (this.failedLogins.get(client)?.count ?? 0) + 1
    const { maxFailedLogins, loginLockoutMs } = this.config
    this.failedLogins.set(client, { count, expiresAt: now + loginLockoutMs })
    if (count >= maxFailedLogins) {
      this.logger.warn(`A client is locked out for ${loginLockoutMs} ms after ${count} failed logins`)
    }
  }

  constructor(
    private readonly config: Pick<ConfigurationServer, 'maxFailedLogins' | 'loginLockoutMs'>,
  ) {}
}
