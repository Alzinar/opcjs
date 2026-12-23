/**
 * Waits until `operation` has ended, successfully or not, but not longer than `timeoutMs`. For
 * cleaning up, which must not be held up by a server that does not answer.
 */
export async function waitAtMost(
  timeoutMs: number,
  operation: Promise<unknown> | undefined,
): Promise<void> {
  if (!operation) return

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  await Promise.race([operation.catch(() => undefined), timeout])
  clearTimeout(timer)
}
