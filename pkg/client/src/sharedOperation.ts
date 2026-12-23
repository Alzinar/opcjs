/** Lets callers that need the same operation at the same time share a single run of it. */
export class SharedOperation {
  private current: Promise<void> | undefined

  get isRunning(): boolean {
    return this.current !== undefined
  }

  /** Starts `operation`, or joins the run that is under way. */
  run(operation: () => Promise<void>): Promise<void> {
    if (this.current) return this.current

    const run = operation().finally(() => {
      if (this.current === run) this.current = undefined
    })
    this.current = run
    return run
  }

  /** Makes the next call start a new run, because the current one is outdated. */
  abandon(): void {
    this.current = undefined
  }
}
