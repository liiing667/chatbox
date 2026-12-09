import type { CapturedStrip } from './types'

export interface TilePlan {
  /** CSS-pixel scroll offset used when capturing this tile. */
  scrollTop: number
  /** Rows covered; the final tile may be shorter than the viewport. */
  height: number
  /** Index of the tile, zero-based from the top of the document. */
  index: number
}

/**
 * Split a document of `documentHeight` rows into viewport-sized capture
 * tiles. Tiles never overlap and the last tile is clipped to the document
 * boundary, so concatenation yields exactly the full image with no duplicated
 * or missing rows.
 */
export function planTiles(documentHeight: number, viewportHeight: number): TilePlan[] {
  if (!Number.isSafeInteger(documentHeight) || documentHeight <= 0) {
    throw new RangeError(`Invalid document height: ${documentHeight}`)
  }
  if (!Number.isSafeInteger(viewportHeight) || viewportHeight <= 0) {
    throw new RangeError(`Invalid viewport height: ${viewportHeight}`)
  }
  const tiles: TilePlan[] = []
  let scrollTop = 0
  let index = 0
  while (scrollTop < documentHeight) {
    const height = Math.min(viewportHeight, documentHeight - scrollTop)
    tiles.push({ scrollTop, height, index })
    scrollTop += height
    index += 1
  }
  return tiles
}

/**
 * Convert Electron's BGRA bitmap into the RGBA byte order PNG expects. The
 * swap is done in place on a fresh buffer so the caller can release the source
 * immediately; alpha is preserved byte-for-byte (transparent images stay
 * transparent).
 */
export function bgraToRgba(strip: CapturedStrip): Buffer {
  const expected = strip.width * strip.height * 4
  if (strip.bitmap.length !== expected) {
    throw new RangeError(`Bitmap is ${strip.bitmap.length} bytes, expected ${expected}`)
  }
  const out = Buffer.from(strip.bitmap) // copy; never mutate the NativeImage-owned buffer
  for (let offset = 0; offset < out.length; offset += 4) {
    const blue = out[offset]
    const red = out[offset + 2]
    out[offset] = red
    out[offset + 2] = blue
  }
  return out
}

/**
 * Slice a captured strip to exactly `height` rows. capturePage always returns
 * the full viewport, so the last (bottom) tile must be cropped to the remaining
 * document height to avoid a blank/garbage tail.
 */
export function cropStripToHeight(strip: CapturedStrip, height: number): CapturedStrip {
  if (height === strip.height) return strip
  if (height <= 0 || height > strip.height) {
    throw new RangeError(`Cannot crop strip of ${strip.height} rows to ${height}`)
  }
  const rowBytes = strip.width * 4
  return {
    bitmap: strip.bitmap.subarray(0, rowBytes * height),
    width: strip.width,
    height,
  }
}
