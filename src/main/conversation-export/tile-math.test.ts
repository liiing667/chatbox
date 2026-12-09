import { describe, expect, it } from 'vitest'
import { bgraToRgba, cropStripToHeight, planTiles } from './tile-math'

describe('planTiles', () => {
  it('covers the document with no overlap and a clipped final tile', () => {
    const tiles = planTiles(10, 4)
    expect(tiles.map((t) => [t.scrollTop, t.height])).toEqual([
      [0, 4],
      [4, 4],
      [8, 2],
    ])
    expect(tiles.reduce((sum, tile) => sum + tile.height, 0)).toBe(10)
  })

  it('returns a single tile when the viewport is taller than the document', () => {
    expect(planTiles(3, 100)).toEqual([{ scrollTop: 0, height: 3, index: 0 }])
  })

  it('rejects invalid dimensions', () => {
    expect(() => planTiles(0, 10)).toThrow(/height/)
    expect(() => planTiles(10, 0)).toThrow(/viewport/)
    expect(() => planTiles(-1, 10)).toThrow()
  })
})

describe('bgraToRgba', () => {
  it('swaps B and R while preserving G and alpha', () => {
    // One pixel encoded as BGRA = [B=1, G=2, R=3, A=4]
    const strip = { bitmap: Buffer.from([1, 2, 3, 4]), width: 1, height: 1 }
    const rgba = bgraToRgba(strip)
    expect([...rgba]).toEqual([3, 2, 1, 4])
    // Source buffer is not mutated.
    expect([...strip.bitmap]).toEqual([1, 2, 3, 4])
  })

  it('rejects a bitmap whose size does not match its dimensions', () => {
    expect(() => bgraToRgba({ bitmap: Buffer.alloc(7), width: 2, height: 1 })).toThrow(/expected/)
  })
})

describe('cropStripToHeight', () => {
  it('keeps the top rows and drops the tail', () => {
    const strip = { bitmap: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]), width: 1, height: 2 }
    const cropped = cropStripToHeight(strip, 1)
    expect(cropped.height).toBe(1)
    expect([...cropped.bitmap]).toEqual([0, 1, 2, 3])
  })

  it('returns the same strip when no cropping is needed', () => {
    const strip = { bitmap: Buffer.alloc(4), width: 1, height: 1 }
    expect(cropStripToHeight(strip, 1)).toBe(strip)
  })
})
