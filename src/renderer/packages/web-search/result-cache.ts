import type { SearchResultItem } from '@shared/types'

/**
 * In-memory cache for web-search results with two guarantees the previous cachified setup lacked:
 *
 * 1. Rejected upstream work is never stored. A business refusal must surface as a failure, and once
 *    the upstream service recovers a retry has to reach it again instead of replaying an empty or
 *    erroring outcome that was cached as "success".
 * 2. Concurrent calls with the same identity share one in-flight upstream request, so the upstream
 *    provider is hit at most once per distinct query/filter combination, even under parallel calls.
 *
 * The cache key is built by the caller from every setting that changes the upstream request
 * (provider, credentials, base URL, result count, time range, …), so changing a filter always
 * produces a fresh identity rather than reusing stale results.
 */

export interface CachedSearchEntry {
  value: SearchResultItem[]
  expireAt: number
}

export class WebSearchResultCache {
  private readonly entries = new Map<string, CachedSearchEntry>()
  private readonly pending = new Map<string, Promise<SearchResultItem[]>>()

  constructor(private readonly ttlMs: number = 1000 * 60 * 5) {}

  get(key: string, now: number = Date.now()): SearchResultItem[] | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expireAt <= now) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  /**
   * Returns the cached value when fresh, otherwise runs `load` once for the key and caches only a
   * fulfilled result. Concurrent calls for the same key while `load` is running receive the same
   * promise, so `load` executes a single time per key regardless of caller count.
   */
  async getOrLoad(key: string, load: () => Promise<SearchResultItem[]>): Promise<SearchResultItem[]> {
    const cached = this.get(key)
    if (cached) return cached

    const inFlight = this.pending.get(key)
    if (inFlight) return inFlight

    const promise = load()
      .then((value) => {
        // Only fulfilled values are cached; a rejection leaves no trace so the next call retries.
        this.entries.set(key, { value, expireAt: Date.now() + this.ttlMs })
        return value
      })
      .finally(() => {
        this.pending.delete(key)
      })

    this.pending.set(key, promise)
    return promise
  }

  /** True while a request for `key` is still running. Test/observability helper. */
  isPending(key: string): boolean {
    return this.pending.has(key)
  }

  /** Drops cached values without touching in-flight work; used by connection checks and tests. */
  clear(): void {
    this.entries.clear()
  }
}
