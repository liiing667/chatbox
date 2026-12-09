import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { exportConversationPng } from './export-orchestrator'
import { readPngMeta } from './png-reader'
import type { ByteSink, CapturedStrip, CaptureSurface } from './types'

/**
 * Performance guard for the hardest target: a 1200 x 100,000 CSS-pixel
 * conversation. Capture is synthesized (no display server in CI) but every
 * other stage — tile conversion, streaming deflate, IDAT/table framing, and
 * disk writes — runs the real production code path.
 */
describe('conversation export performance budget', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'chatbox-perf-test-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it(
    'finishes a 1200x100000 export within 15s and keeps live RGBA memory bounded',
    async () => {
      const width = 1200
      const height = 100_000
      const viewportHeight = 2048
      const surface: CaptureSurface = new PerfSurface(width, height, viewportHeight)
      const file = path.join(dir, 'perf.png')
      let handle: Awaited<ReturnType<typeof open>> | null = null
      const createSink = (): ByteSink => ({
        write: async (bytes) => {
          if (!handle) handle = await open(file, 'w')
          await handle.write(bytes)
        },
        close: async () => {
          if (handle) await handle.close()
          handle = null
        },
      })

      const baselineHeap = process.memoryUsage().heapUsed
      let peakHeapDelta = 0
      const timer = setInterval(() => {
        peakHeapDelta = Math.max(peakHeapDelta, process.memoryUsage().heapUsed - baselineHeap)
      }, 50)

      const started = Date.now()
      const result = await exportConversationPng(
        { surfaceFactory: { openExportSurface: async () => surface }, createSink, viewportHeight },
        { sessionId: 'perf', width }
      )
      const elapsedMs = Date.now() - started
      clearInterval(timer)

      expect(result.height).toBe(height)
      expect(elapsedMs).toBeLessThan(15_000)

      // The full raster would be ~458 MiB; tile-bounded processing must stay a
      // small fraction of that. Allow generous headroom for zlib/Node overhead.
      expect(peakHeapDelta).toBeLessThan(96 * 1024 * 1024)

      const readHandle = await open(file, 'r')
      try {
        const meta = await readPngMeta(readHandle)
        expect(meta).toMatchObject({ width, height })
        // A mostly-flat transcript compresses dramatically; the file must be a
        // valid, complete PNG far smaller than the raw 458 MiB raster.
        const fileStat = await stat(file)
        expect(fileStat.size).toBeGreaterThan(0)
        expect(fileStat.size).toBeLessThan(64 * 1024 * 1024)
      } finally {
        await readHandle.close()
      }
    },
    30_000
  )
})

class PerfSurface implements CaptureSurface {
  private scrollTop = 0
  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly viewportHeight: number
  ) {}

  async measureDocument(): Promise<{ width: number; height: number }> {
    return { width: this.width, height: this.height }
  }

  async scrollTo(scrollTop: number): Promise<void> {
    this.scrollTop = scrollTop
  }

  async captureViewport(): Promise<CapturedStrip> {
    const rows = Math.min(this.viewportHeight, this.height - this.scrollTop)
    // Simulate a realistic text-ish surface rather than an all-zero buffer,
    // which would compress unrealistically well.
    const bitmap = Buffer.allocUnsafe(this.width * rows * 4)
    for (let i = 0; i < bitmap.length; i += 4) {
      const row = this.scrollTop + ((i / 4 / this.width) | 0)
      bitmap[i] = 245 // B
      bitmap[i + 1] = (row * 3) & 0xff // G
      bitmap[i + 2] = 30 // R
      bitmap[i + 3] = 255 // A
    }
    return { bitmap, width: this.width, height: rows }
  }

  async destroy(): Promise<void> {}
}
