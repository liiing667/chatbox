import { describe, expect, it } from 'vitest'
import { KeyedTaskQueue } from './link-read-queue'

// Mirrors the stated upstream extraction cost (~250ms per page) and the concurrency cap of two.
const EXTRACTION_MS = 250
const MAX_ACTIVE = 2

describe('multi-page evidence read capacity gate', () => {
  it('reads eight distinct pages with at most two active requests and no cross-talk', async () => {
    const queue = new KeyedTaskQueue<{ url: string; facts: string }>({ maxActive: MAX_ACTIVE })
    let active = 0
    let peak = 0
    const seen = new Set<string>()

    const urls = Array.from({ length: 8 }, (_, i) => `https://example.com/evidence-${i}`)
    const start = Date.now()
    const pages = await Promise.all(
      urls.map((url) =>
        queue.run(url, async () => {
          active += 1
          peak = Math.max(peak, active)
          seen.add(url)
          await new Promise((resolve) => setTimeout(resolve, EXTRACTION_MS))
          active -= 1
          return { url, facts: `Facts unique to ${url}` }
        })
      )
    )
    const elapsed = Date.now() - start

    expect(peak).toBeLessThanOrEqual(MAX_ACTIVE)
    expect(seen.size).toBe(8)
    // Each distinct URL is submitted exactly once and every page returns its own complete facts.
    expect(pages.map((p) => p.url)).toEqual(urls)
    expect(new Set(pages.map((p) => p.facts)).size).toBe(8)
    // 8 pages at 250ms with concurrency 2 => ~4 waves => ~1000ms, comfortably inside the budget.
    expect(elapsed).toBeLessThan(3_000)
  })

  it('keeps the median of three full evidence reads within three seconds', async () => {
    const durations: number[] = []
    const urls = Array.from({ length: 8 }, (_, i) => `https://example.com/round-${i}`)

    for (let round = 0; round < 3; round++) {
      const queue = new KeyedTaskQueue<{ url: string }>({ maxActive: MAX_ACTIVE })
      const start = Date.now()
      await Promise.all(
        urls.map((url) =>
          queue.run(url, () => new Promise((resolve) => setTimeout(() => resolve({ url }), EXTRACTION_MS)))
        )
      )
      durations.push(Date.now() - start)
    }

    const sorted = [...durations].sort((a, b) => a - b)
    const median = sorted[1]
    expect(median).toBeLessThanOrEqual(3_000)
  })
})
