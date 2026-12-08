import { describe, expect, it, vi } from 'vitest'
import { WebSearchResultCache } from './result-cache'

const item = (title: string) => [{ title, snippet: 's', link: `https://example.com/${title}` }]

describe('WebSearchResultCache', () => {
  it('caches a fulfilled value and serves subsequent calls without reloading', async () => {
    const cache = new WebSearchResultCache(10_000)
    const load = vi.fn(async () => item('first'))

    const a = await cache.getOrLoad('k', load)
    const b = await cache.getOrLoad('k', load)

    expect(load).toHaveBeenCalledTimes(1)
    expect(b).toEqual(a)
  })

  it('coalesces concurrent calls with the same key into one upstream load', async () => {
    const cache = new WebSearchResultCache(10_000)
    let started = 0
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          started += 1
          setTimeout(() => resolve(item('shared')), 20)
        })
    )

    const [a, b, c] = await Promise.all([
      cache.getOrLoad('same', load),
      cache.getOrLoad('same', load),
      cache.getOrLoad('same', load),
    ])

    expect(started).toBe(1)
    expect(load).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
    expect(b).toEqual(c)
  })

  it('never caches a rejection and retries on the next call after recovery', async () => {
    const cache = new WebSearchResultCache(10_000)
    const failing = vi.fn(async () => {
      throw new Error('upstream refused')
    })

    await expect(cache.getOrLoad('k', failing)).rejects.toThrow('upstream refused')
    expect(cache.isPending('k')).toBe(false)

    // After the upstream recovers, the next identical call reaches it again and succeeds.
    const recovered = vi.fn(async () => item('recovered'))
    await expect(cache.getOrLoad('k', recovered)).resolves.toEqual(item('recovered'))
    expect(recovered).toHaveBeenCalledTimes(1)

    // The successful value is then cached.
    await cache.getOrLoad('k', recovered)
    expect(recovered).toHaveBeenCalledTimes(1)
  })

  it('keeps distinct keys independent while each in-flight key runs once', async () => {
    const cache = new WebSearchResultCache(10_000)
    const load = vi.fn(async ({ key }: { key: string }) => item(key))

    const results = await Promise.all([
      cache.getOrLoad('url-a', () => load({ key: 'a' })),
      cache.getOrLoad('url-a', () => load({ key: 'a' })),
      cache.getOrLoad('url-b', () => load({ key: 'b' })),
    ])

    expect(load).toHaveBeenCalledTimes(2)
    expect(results[0]).toEqual(item('a'))
    expect(results[2]).toEqual(item('b'))
  })

  it('expires entries after the TTL', async () => {
    const ttl = 100
    const cache = new WebSearchResultCache(ttl)
    const load = vi.fn(async () => item('fresh'))

    await cache.getOrLoad('k', load)
    const before = Date.now()
    expect(cache.get('k', before + ttl - 1)).toBeDefined()
    expect(cache.get('k', before + ttl + 1)).toBeUndefined()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('clear() drops stored values but leaves the cache usable', async () => {
    const cache = new WebSearchResultCache(10_000)
    const load = vi.fn(async () => item('x'))
    await cache.getOrLoad('k', load)
    cache.clear()
    await cache.getOrLoad('k', load)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
