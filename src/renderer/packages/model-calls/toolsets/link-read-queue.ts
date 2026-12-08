/**
 * Bounds concurrent web-page reads and de-duplicates identical in-flight reads.
 *
 * Upstream extraction takes roughly 250ms per page, so fanning out every model tool call at once
 * would overwhelm the provider. The semaphore keeps the number of ACTIVE upstream requests at or
 * below `maxActive`, while the per-key map makes sure two callers asking for the same URL while
 * the first read is running share that one request: every distinct URL is submitted once.
 */

export interface KeyedTaskQueueOptions {
  /** Maximum number of tasks executing their upstream work simultaneously. */
  maxActive: number
}

export class KeyedTaskQueue<T> {
  private active = 0
  private readonly waiters: Array<() => void> = []
  private readonly pending = new Map<string, Promise<T>>()

  constructor(private readonly options: KeyedTaskQueueOptions) {
    if (options.maxActive < 1) throw new Error('KeyedTaskQueue requires maxActive >= 1')
  }

  /** Number of upstream tasks currently running. Exposed for capacity assertions/tests. */
  get activeCount(): number {
    return this.active
  }

  /** Number of distinct keys whose task has not settled yet. */
  get pendingCount(): number {
    return this.pending.size
  }

  private async acquire(): Promise<void> {
    // Re-check after each wake: a slot may have been taken by another waiter while this one was
    // queued. Releasing always decrements `active`, so the count can never leak across tasks.
    while (this.active >= this.options.maxActive) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    this.active += 1
  }

  private release(): void {
    this.active -= 1
    const next = this.waiters.shift()
    if (next) {
      next()
    }
  }

  /**
   * Runs `task` for `key`, or shares the in-flight promise when an identical key is already
   * running. At most `maxActive` tasks execute `task` at any moment; the concurrency counter only
   * brackets real upstream work, not callers waiting on a shared promise.
   */
  run(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key)
    if (existing) return existing

    const promise = (async () => {
      await this.acquire()
      try {
        return await task()
      } finally {
        this.release()
      }
    })().finally(() => {
      this.pending.delete(key)
    })

    this.pending.set(key, promise)
    return promise
  }
}
