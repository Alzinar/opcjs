import * as fsp from 'node:fs/promises'

const RETRY_DELAY_MS = 10
/** Age from which a lock is considered to be left over from a crashed process. */
const STALE_AFTER_MS = 10_000

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

/** Creates the lock file and returns whether it did not exist before. */
async function tryLock(lockPath: string): Promise<boolean> {
  try {
    await fsp.writeFile(lockPath, '', { flag: 'wx' })
    return true
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return false
    throw error
  }
}

async function isStale(lockPath: string): Promise<boolean> {
  try {
    const { mtimeMs } = await fsp.stat(lockPath)
    return Date.now() - mtimeMs > STALE_AFTER_MS
  } catch (error) {
    // Released in the meantime.
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

/**
 * Runs `action` while no other process does so with the same lock file. Only for short actions, as
 * others take over the lock after 10 seconds.
 *
 * @param lockPath - File that exists while the lock is held. Its directory has to exist.
 */
export async function withFileLock<T>(lockPath: string, action: () => Promise<T>): Promise<T> {
  while (!(await tryLock(lockPath))) {
    if (await isStale(lockPath)) {
      await fsp.rm(lockPath, { force: true })
    } else {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    }
  }
  try {
    return await action()
  } finally {
    await fsp.rm(lockPath, { force: true })
  }
}
