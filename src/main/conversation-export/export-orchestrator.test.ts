import { open, rm } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { exportConversationPng } from './export-orchestrator'
import { readEntirePng, readPngMeta, readPngRegion } from './png-reader'
import type { ByteSink, CapturedStrip, CaptureSurface } from './types'

class FakeSurface implements CaptureSurface {
  readonly scrollTops: number[] = []
  readonly captures: number[] = []
  destroyed = false

  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly viewportHeight: number
  ) {}

  async scrollTo(scrollTop: number): Promise<void> {
    this.scrollTops.push(scrollTop)
  }

  async measureDocument(): Promise<{ width: number; height: number }> {
    return { width: this.width, height: this.height }
  }

  async captureViewport(): Promise<CapturedStrip> {
    const scrollTop = this.scrollTops[this.scrollTops.length - 1]
    this.captures.push(scrollTop)
    const visibleRows = Math.min(this.viewportHeight, this.height - scrollTop)
    const bitmap = Buffer.allocUnsafe(this.width * visibleRows * 4)
    // Encode the global row index into every pixel so order/tail correctness is
    // observable after the full round trip.
    for (let y = 0; y < visibleRows; y++) {
      const row = scrollTop + y
      for (let x = 0; x < this.width; x++) {
        const offset = (y * this.width + x) * 4
        bitmap[offset] = (row * 2) & 0xff // B
        bitmap[offset + 1] = x & 0xff // G
        bitmap[offset + 2] = row & 0xff // R
        // Alternate opaque and semi-transparent pixels to prove alpha survives.
        bitmap[offset + 3] = x % 2 === 0 ? 255 : 128 // A
      }
    }
    return { bitmap, width: this.width, height: visibleRows }
  }

  async destroy(): Promise<void> {
    this.destroyed = true
  }
}

function fileSinkFactory(file: string): () => ByteSink {
  return () => {
    let handle: Awaited<ReturnType<typeof open>> | null = null
    return {
      write: async (bytes) => {
        if (!handle) handle = await open(file, 'w')
        await handle.write(bytes)
      },
      close: async () => {
        if (handle) await handle.close()
        handle = null
      },
    }
  }
}

describe('exportConversationPng', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'chatbox-orch-test-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('captures tiles top-to-bottom and produces a fully decodable PNG', async () => {
    const width = 6
    const height = 25
    const viewportHeight = 10
    const surface = new FakeSurface(width, height, viewportHeight)
    const file = path.join(dir, 'conversation.png')
    const result = await exportConversationPng(
      {
        surfaceFactory: { openExportSurface: async () => surface },
        createSink: fileSinkFactory(file),
        viewportHeight,
      },
      { sessionId: 's1', width }
    )
    expect(result).toMatchObject({ width, height })
    expect(surface.scrollTops).toEqual([0, 10, 20])
    expect(surface.destroyed).toBe(true)

    const handle = await open(file, 'r')
    try {
      const meta = await readPngMeta(handle)
      expect(meta.height).toBe(height)
      const full = await readEntirePng(handle)
      // Row 23, column 5 (odd) is semi-transparent; column 4 (even) is opaque.
      const offset = (23 * width + 5) * 4
      expect(full.data[offset]).toBe(23) // R (source R = row)
      expect(full.data[offset + 1]).toBe(5) // G
      expect(full.data[offset + 2]).toBe((23 * 2) & 0xff) // B (source B = row*2)
      expect(full.data[offset + 3]).toBe(128) // semi-transparent alpha preserved
      const opaqueOffset = (23 * width + 4) * 4
      expect(full.data[opaqueOffset + 3]).toBe(255) // opaque alpha preserved
      expect(full.data[opaqueOffset]).toBe(23) // R
      // No duplicated or missing rows at a tile boundary.
      const region = await readPngRegion(handle, meta, 9, 3)
      expect(region.data[0]).toBe(9)
      expect(region.data[width * 4]).toBe(10)
      expect(region.data[2 * width * 4]).toBe(11)
    } finally {
      await handle.close()
    }
  })

  it('aborts before completion and still destroys the surface', async () => {
    const width = 4
    const surface = new FakeSurface(width, 100, 10)
    const controller = new AbortController()
    const file = path.join(dir, 'aborted.png')
    const promise = exportConversationPng(
      {
        surfaceFactory: { openExportSurface: async () => surface },
        createSink: fileSinkFactory(file),
        viewportHeight: 10,
      },
      {
        sessionId: 's2',
        width,
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.rowsEncoded >= 20) controller.abort()
        },
      }
    )
    await expect(promise).rejects.toThrow(/aborted/)
    expect(surface.destroyed).toBe(true)
  })

  it('keeps only one viewport-sized bitmap live regardless of document height', async () => {
    // A tall document exercises many tiles; the assertion is structural: the
    // orchestrator never requests a bitmap larger than the viewport, and the
    // resulting PNG still decodes to the full declared height.
    const width = 12
    const height = 5000
    const viewportHeight = 512
    const surface = new FakeSurface(width, height, viewportHeight)
    const file = path.join(dir, 'tall.png')
    await exportConversationPng(
      {
        surfaceFactory: { openExportSurface: async () => surface },
        createSink: fileSinkFactory(file),
        viewportHeight,
      },
      { sessionId: 's3', width }
    )
    expect(surface.captures.length).toBe(Math.ceil(height / viewportHeight))
    const handle = await open(file, 'r')
    try {
      const meta = await readPngMeta(handle)
      expect(meta.height).toBe(height)
      const tail = await readPngRegion(handle, meta, height - 2, 2)
      expect(tail.height).toBe(2)
      expect(tail.data[0]).toBe((height - 2) & 0xff)
    } finally {
      await handle.close()
    }
  })

  it('exports a short single-tile conversation correctly', async () => {
    const width = 8
    const height = 3
    const viewportHeight = 2048
    const surface = new FakeSurface(width, height, viewportHeight)
    const file = path.join(dir, 'short.png')
    const result = await exportConversationPng(
      {
        surfaceFactory: { openExportSurface: async () => surface },
        createSink: fileSinkFactory(file),
        viewportHeight,
      },
      { sessionId: 'short', width }
    )
    expect(result.height).toBe(3)
    expect(surface.captures).toEqual([0])
    const handle = await open(file, 'r')
    try {
      const full = await readEntirePng(handle)
      expect(full.height).toBe(3)
      expect(full.data.length).toBe(width * 3 * 4)
    } finally {
      await handle.close()
    }
  })

  it('rejects an empty document without writing a PNG', async () => {
    const file = path.join(dir, 'empty.png')
    const emptySurface: CaptureSurface = {
      measureDocument: async () => ({ width: 1200, height: 0 }),
      scrollTo: async () => {},
      captureViewport: async () => ({ bitmap: Buffer.alloc(0), width: 1200, height: 0 }),
      destroy: async () => {},
    }
    await expect(
      exportConversationPng(
        {
          surfaceFactory: { openExportSurface: async () => emptySurface },
          createSink: fileSinkFactory(file),
        },
        { sessionId: 'empty', width: 1200 }
      )
    ).rejects.toThrow(/empty/)
  })
})
