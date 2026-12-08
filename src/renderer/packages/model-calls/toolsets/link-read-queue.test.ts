import { describe, expect, it, vi } from 'vitest'
import { KeyedTaskQueue } from './link-read-queue'

/** Resolves all pending microtask/timer callbacks up to the given delay. */
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('KeyedTaskQueue', () => {
  it('rejects an invalid concurrency limit', () => {
    expect(() => new KeyedTaskQueue({ maxActive: 0 })).toThrow('maxActive')
  })

  it('never exceeds the cap under a burst with staggered completion', async () => {
    const maxActive = 2
    const queue = new KeyedTaskQueue<number>({ maxActive })
    let active = 0
    let peak = 0
    let violations = 0

    const task = (i: number) => () =>
      new Promise<number>((resolve) => {
        active += 1
        peak = Math.max(peak, active)
        if (active > maxActive) violations += 1
        // Staggered, jittery completion stresses the hand-off between waiters.
        setTimeout(
          () => {
            active -= 1
            resolve(i)
          },
          5 + ((i * 7) % 20)
        )
      })

    const all = Array.from({ length: 30 }, (_, i) => queue.run(`u-${i}`, task(i)))
    const values = await Promise.all(all)

    expect(violations).toBe(0)
    expect(peak).toBe(maxActive)
    expect(queue.activeCount).toBe(0)
    expect(values).toEqual(Array.from({ length: 30 }, (_, i) => i))
  })

  it('never runs more than maxActive tasks at once', async () => {
    const maxActive = 2
    const queue = new KeyedTaskQueue<string>({ maxActive })
    let active = 0
    let peak = 0

    const task = (label: string, delay: number) => () =>
      new Promise<string>((resolve) => {
        active += 1
        peak = Math.max(peak, active)
        setTimeout(() => {
          active -= 1
          resolve(label)
        }, delay)
      })

    const urls = Array.from({ length: 8 }, (_, i) => `https://example.com/page-${i}`)
    const results = await Promise.all(urls.map((url, i) => queue.run(url, task(url, 25))))

    expect(peak).toBeLessThanOrEqual(maxActive)
    expect(peak).toBe(maxActive)
    expect(results).toEqual(urls)
  })

  it('submits each distinct URL exactly once even under duplicate concurrent calls', async () => {
    const queue = new KeyedTaskQueue<string>({ maxActive: 2 })
    const upstream = vi.fn(
      (url: string) =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve(`content of ${url}`), 20)
        })
    )

    const urls = ['https://a.test', 'https://b.test', 'https://c.test']
    // Every URL is requested three times concurrently; each must hit the upstream once.
    const calls = urls.flatMap((url) => [
      queue.run(url, () => upstream(url)),
      queue.run(url, () => upstream(url)),
      queue.run(url, () => upstream(url)),
    ])
    const results = await Promise.all(calls)

    expect(upstream).toHaveBeenCalledTimes(urls.length)
    for (const url of urls) {
      expect(upstream).toHaveBeenCalledWith(url)
      const matching = results.filter((r) => r === `content of ${url}`)
      expect(matching).toHaveLength(3)
    }
  })

  it('does not mix results between URLs (no cross-talk)', async () => {
    const queue = new KeyedTaskQueue<{ url: string }>({ maxActive: 2 })
    const task = (url: string) => async () => {
      await settle(10)
      return { url }
    }

    const urls = Array.from({ length: 8 }, (_, i) => `https://example.com/${i}`)
    const results = await Promise.all(urls.map((url) => queue.run(url, task(url))))

    expect(results.map((r) => r.url)).toEqual(urls)
    expect(new Set(results).size).toBe(urls.length)
  })

  it('releases capacity after a failure so later tasks still run', async () => {
    const queue = new KeyedTaskQueue<string>({ maxActive: 2 })
    const failing = () =>
      new Promise<string>((_, reject) => {
        setTimeout(() => reject(new Error('boom')), 10)
      })

    await expect(queue.run('https://fail.test', failing)).rejects.toThrow('boom')
    expect(queue.activeCount).toBe(0)
    expect(queue.pendingCount).toBe(0)

    const after = await queue.run('https://ok.test', async () => 'recovered')
    expect(after).toBe('recovered')
  })

  it('propagates a shared failure to every caller waiting on the same key', async () => {
    const queue = new KeyedTaskQueue<string>({ maxActive: 2 })
    let attempts = 0
    const failing = () =>
      new Promise<string>((_, reject) => {
        attempts += 1
        setTimeout(() => reject(new Error('refused')), 10)
      })

    const results = await Promise.allSettled([
      queue.run('u', failing),
      queue.run('u', failing),
      queue.run('u', failing),
    ])

    expect(attempts).toBe(1)
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    // A later call is a fresh attempt because the rejected promise is not retained.
    await expect(queue.run('u', async () => 'ok')).resolves.toBe('ok')
  })
})
