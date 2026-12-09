import { deflate, type ZlibOptions } from 'node:zlib'
import { promisify } from 'node:util'
import { IEND_CHUNK, PNG_SIGNATURE, encodeChunk, encodeIhdr } from './png-chunks'

const deflateAsync = promisify(deflate)

/**
 * Maximum compressed bytes bundled into one IDAT chunk. The chunk buffers
 * themselves stay small; they are only concatenated/copied at finish() time
 * one chunk at a time, so peak heap stays independent of image height.
 */
const MAX_IDAT_PAYLOAD = 1024 * 1024

/** Raw filtered pixels accumulated before one zlib member stream is cut. */
const MAX_RAW_BLOCK = 4 * 1024 * 1024

/**
 * Ancillary chunk type carrying the compressed byte length of every zlib
 * member inside the IDAT stream. The second letter is lowercase, so the chunk
 * is ancillary: conforming PNG decoders that do not know it skip it safely.
 * Our own reader uses the table to find member boundaries without heuristics.
 */
export const LENGTH_TABLE_CHUNK = 'cbLz'

export interface RgbaTile {
  /** RGBA rows, tightly packed, width * 4 bytes each. */
  data: Buffer
  width: number
  height: number
}

export interface PngStreamEncoderOptions {
  width: number
  height: number
  /** Sink for encoded PNG byte ranges; writes happen in order, exactly once. */
  write: (bytes: Buffer) => Promise<void>
  zlib?: ZlibOptions
}

/**
 * Encodes an arbitrarily tall RGBA image as a single PNG while never holding
 * more than one tile (plus one small IDAT buffer) in memory.
 *
 * Every scanline is emitted with PNG filter type 0 (None). PNG's adaptive
 * filtering permits mixing filters per scanline, so this is always valid.
 *
 * The IDAT payload is a sequence of independent, complete zlib member streams
 * (each spanning at most {@link MAX_RAW_BLOCK} raw bytes). Their compressed
 * lengths are recorded up-front in the {@link LENGTH_TABLE_CHUNK} ancillary
 * chunk, which lets the reader slice members exactly without re-scanning the
 * deflate byte stream.
 */
export class PngStreamEncoder {
  private readonly width: number
  private readonly height: number
  private readonly write: (bytes: Buffer) => Promise<void>
  private readonly zlibOptions: ZlibOptions
  private rowsWritten = 0
  /** Raw filtered scanlines queued but not yet deflated. */
  private readonly rawChunks: Buffer[] = []
  private rawBytes = 0
  private idat: Buffer[] = []
  private idatBytes = 0
  /** Compressed length of each finished zlib member, in emission order. */
  private readonly memberLengths: number[] = []
  /** Fully serialized IDAT chunks, awaiting the ordered write in finish(). */
  private readonly idatChunks: Buffer[] = []

  constructor(options: PngStreamEncoderOptions) {
    if (options.width <= 0 || options.height <= 0) throw new RangeError('PNG dimensions must be positive')
    this.width = options.width
    this.height = options.height
    this.write = options.write
    // Level 1 is roughly 2-3x faster than the default while staying within a
    // few percent of size for text-heavy, mostly-flat chat surfaces.
    this.zlibOptions = { level: 1, ...options.zlib }
  }

  /** Emit signature + IHDR. The length table and IDAT follow in finish(). */
  async begin(): Promise<void> {
    await this.write(Buffer.from(PNG_SIGNATURE))
    await this.write(
      encodeIhdr({ width: this.width, height: this.height, bitDepth: 8, colorType: 6, interlace: 0 })
    )
  }

  /**
   * Add one RGBA strip. Tiles must arrive top-to-bottom and tile widths must
   * equal the image width; the final tile may be shorter.
   */
  async addTile(tile: RgbaTile): Promise<void> {
    if (tile.width !== this.width) {
      throw new RangeError(`Tile width ${tile.width} does not match image width ${this.width}`)
    }
    const expected = tile.width * tile.height * 4
    if (tile.data.length !== expected) {
      throw new RangeError(`Tile data is ${tile.data.length} bytes, expected ${expected}`)
    }
    if (this.rowsWritten + tile.height > this.height) {
      throw new RangeError(`Tiles overflow image height (${this.rowsWritten}+${tile.height} > ${this.height})`)
    }
    const rowBytes = this.width * 4
    for (let y = 0; y < tile.height; y++) {
      const filtered = Buffer.allocUnsafe(rowBytes + 1)
      filtered[0] = 0
      tile.data.copy(filtered, 1, y * rowBytes, (y + 1) * rowBytes)
      this.rawChunks.push(filtered)
      this.rawBytes += filtered.length
      this.rowsWritten += 1
      if (this.rawBytes >= MAX_RAW_BLOCK) await this.flushRaw()
    }
  }

  private async flushRaw(): Promise<void> {
    if (this.rawBytes === 0) return
    const block = Buffer.concat(this.rawChunks, this.rawBytes)
    this.rawChunks.length = 0
    this.rawBytes = 0
    const compressed = await deflateAsync(block, this.zlibOptions)
    this.memberLengths.push(compressed.length)
    this.idat.push(compressed)
    this.idatBytes += compressed.length
    if (this.idatBytes >= MAX_IDAT_PAYLOAD) await this.flushIdat()
  }

  private async flushIdat(): Promise<void> {
    if (this.idatBytes === 0) return
    const payload = Buffer.concat(this.idat, this.idatBytes)
    this.idat = []
    this.idatBytes = 0
    this.idatChunks.push(encodeChunk('IDAT', payload))
  }

  private encodeLengthTable(): Buffer {
    const table = Buffer.allocUnsafe(4 * this.memberLengths.length)
    this.memberLengths.forEach((length, index) => table.writeUInt32BE(length, index * 4))
    return encodeChunk(LENGTH_TABLE_CHUNK, table)
  }

  /**
   * Flush remaining pixels, write the member length table, then IEND. The
   * resulting PNG is complete and decodable by both this reader and standard
   * PNG tooling (which simply ignores the ancillary table).
   */
  async finish(): Promise<void> {
    if (this.rowsWritten !== this.height) {
      throw new RangeError(`Incomplete PNG: ${this.rowsWritten}/${this.height} rows encoded`)
    }
    await this.flushRaw()
    // Canonical on-disk order: IHDR (begin) -> length table -> IDAT* -> IEND.
    await this.write(this.encodeLengthTable())
    await this.flushIdat()
    for (const chunk of this.idatChunks) await this.write(chunk)
    this.idatChunks.length = 0
    await this.write(IEND_CHUNK)
  }
}
