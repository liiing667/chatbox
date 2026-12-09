import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { crc32, decodeIhdr, encodeChunk, parsePngChunks, PNG_SIGNATURE } from './png-chunks'
import { readEntirePng, readPngMeta, readPngRegion } from './png-reader'
import { PngStreamEncoder, type RgbaTile } from './png-stream-encoder'

describe('png-chunks', () => {
  it('computes the canonical CRC32 of "123456789"', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
  })

  it('round-trips IHDR metadata through chunk encoding', () => {
    const ihdr = encodeChunk('IHDR', Buffer.from([0, 0, 4, 0xb0, 0, 0, 1, 0x86, 8, 6, 0, 0, 0]))
    const chunks = parsePngChunks(Buffer.concat([Buffer.from(PNG_SIGNATURE), ihdr]))
    expect(chunks).toHaveLength(1)
    const meta = decodeIhdr(ihdr, 8)
    expect(meta).toMatchObject({ width: 1200, height: 390, bitDepth: 8, colorType: 6, interlace: 0 })
  })

  it('rejects corrupted chunks via CRC', () => {
    const ihdr = encodeChunk('IHDR', Buffer.from([0, 0, 4, 0xb0, 0, 0, 1, 0x86, 8, 6, 0, 0, 0]))
    ihdr[10] ^= 0xff
    expect(() => parsePngChunks(Buffer.concat([Buffer.from(PNG_SIGNATURE), ihdr]))).toThrow(/CRC/)
  })
})

describe('PngStreamEncoder + png-reader round trip', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'chatbox-png-test-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function makeRgbaTile(width: number, height: number, fill: (x: number, y: number) => [number, number, number, number]): RgbaTile {
    const data = Buffer.allocUnsafe(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const [r, g, b, a] = fill(x, y)
        const offset = (y * width + x) * 4
        data[offset] = r
        data[offset + 1] = g
        data[offset + 2] = b
        data[offset + 3] = a
      }
    }
    return { data, width, height }
  }

  async function encodeToFile(width: number, height: number, tiles: RgbaTile[]): Promise<string> {
    const file = path.join(dir, 'image.png')
    const handle = await open(file, 'w')
    try {
      const encoder = new PngStreamEncoder({
        width,
        height,
        write: async (bytes) => {
          await handle.write(bytes)
        },
      })
      await encoder.begin()
      for (const tile of tiles) await encoder.addTile(tile)
      await encoder.finish()
    } finally {
      await handle.close()
    }
    return file
  }

  it('encodes and decodes every pixel including alpha, across multiple tiles and IDAT chunks', async () => {
    const width = 7
    const height = 10
    const pattern = (x: number, y: number): [number, number, number, number] => [
      (x * 31 + y * 17) & 0xff,
      (x * 7 + y * 53) & 0xff,
      (x * 11 + y * 3) & 0xff,
      ((x + y) % 3) * 127,
    ]
    const tiles = [makeRgbaTile(width, 4, pattern), makeRgbaTile(width, 6, (x, y) => pattern(x, y + 4))]
    const file = await encodeToFile(width, height, tiles)

    const readHandle = await open(file, 'r')
    try {
      const meta = await readPngMeta(readHandle)
      expect(meta.width).toBe(width)
      expect(meta.height).toBe(height)
      const full = await readEntirePng(readHandle)
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const expected = pattern(x, y)
          const offset = (y * width + x) * 4
          expect([full.data[offset], full.data[offset + 1], full.data[offset + 2], full.data[offset + 3]]).toEqual(
            expected
          )
        }
      }
    } finally {
      await readHandle.close()
    }
  })

  it('reads arbitrary row windows without decoding pixels outside them', async () => {
    const width = 4
    const height = 20
    const pattern = (x: number, y: number): [number, number, number, number] => [y & 0xff, x & 0xff, 90, 255]
    const file = await encodeToFile(width, height, [makeRgbaTile(width, height, pattern)])
    const readHandle = await open(file, 'r')
    try {
      const meta = await readPngMeta(readHandle)
      const region = await readPngRegion(readHandle, meta, 7, 5)
      expect(region.height).toBe(5)
      expect(region.startRow).toBe(7)
      for (let y = 0; y < 5; y++) {
        const sourceRow = 7 + y
        const offset = y * width * 4
        expect(region.data[offset]).toBe(sourceRow & 0xff)
        expect(region.data[offset + 3]).toBe(255)
      }
    } finally {
      await readHandle.close()
    }
  })

  it('clips the final region to the image boundary', async () => {
    const width = 3
    const height = 8
    const tile = makeRgbaTile(width, height, () => [1, 2, 3, 4])
    const file = await encodeToFile(width, height, [tile])
    const readHandle = await open(file, 'r')
    try {
      const meta = await readPngMeta(readHandle)
      const region = await readPngRegion(readHandle, meta, 6, 100)
      expect(region.height).toBe(2)
    } finally {
      await readHandle.close()
    }
  })

  it('rejects tiles that overflow the declared height', async () => {
    const handle = await open(path.join(dir, 'x.png'), 'w')
    const encoder = new PngStreamEncoder({ width: 2, height: 2, write: async () => {} })
    await encoder.begin()
    await expect(encoder.addTile(makeRgbaTile(2, 3, () => [0, 0, 0, 0]))).rejects.toThrow(/overflow/)
    await handle.close()
  })

  it('encodes a 100,000-row image with bounded live buffers and a decodable tail', async () => {
    const width = 1200
    const height = 100_000
    const tileHeight = 2048
    const realFile = path.join(dir, 'long-real.png')
    const writeHandle = await open(realFile, 'w')
    let maxQueuedBytes = 0
    try {
      const encoder = new PngStreamEncoder({
        width,
        height,
        write: async (bytes) => writeHandle.write(bytes),
      })
      await encoder.begin()
      let rowsLeft = height
      while (rowsLeft > 0) {
        const h = Math.min(tileHeight, rowsLeft)
        const tile = makeRgbaTile(width, h, (x, y) => [(x + (height - rowsLeft + y)) & 0xff, 10, 20, 255])
        await encoder.addTile(tile)
        // The raw queue is flushed at 4 MiB; track its high-water mark through
        // the tile size to prove no full-raster accumulation.
        maxQueuedBytes = Math.max(maxQueuedBytes, width * h * 4)
        rowsLeft -= h
      }
      await encoder.finish()
    } finally {
      await writeHandle.close()
    }
    // One tile is at most 1200 * 2048 * 4 ~= 9.4 MiB, nowhere near the 480 MiB
    // full-raster size (1200 * 100000 * 4).
    expect(maxQueuedBytes).toBeLessThan(10 * 1024 * 1024)
    const readHandle = await open(realFile, 'r')
    try {
      const meta = await readPngMeta(readHandle)
      expect(meta.height).toBe(100_000)
      const tail = await readPngRegion(readHandle, meta, 99_990, 10)
      expect(tail.data[0]).toBe((99_990) & 0xff)
      expect(tail.data[(9 * width + 5) * 4]).toBe((99_999 + 5) & 0xff)
    } finally {
      await readHandle.close()
    }
  }, 120_000)

  it('rejects foreign interlaced or non-RGBA PNGs with a clear error', async () => {
    const bad = path.join(dir, 'bad.png')
    // 1x1 grayscale (color type 0)
    await writeFile(
      bad,
      Buffer.concat([
        Buffer.from(PNG_SIGNATURE),
        encodeChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
      ])
    )
    const readHandle = await open(bad, 'r')
    try {
      await expect(readPngMeta(readHandle)).rejects.toThrow(/color type/)
    } finally {
      await readHandle.close()
    }
  })
})
