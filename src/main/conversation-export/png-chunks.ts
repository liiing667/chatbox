/**
 * Low-level, allocation-bounded PNG primitives.
 *
 * The full conversation image can be as tall as 100,000 CSS pixels. Holding its
 * RGBA buffer (about 480 MiB at 1200px wide) is forbidden by the memory budget,
 * so every helper here works on fixed-size chunks: callers feed one horizontal
 * strip at a time and never need the complete raster in memory.
 */

export const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export type PngColorType = 0 | 2 | 3 | 4 | 6

export interface IhdrData {
  width: number
  height: number
  bitDepth: number
  colorType: PngColorType
  interlace: 0 | 1
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(bytes: Uint8Array, start = 0, end: number = bytes.length): number {
  let crc = 0xffffffff
  for (let i = start; i < end; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const textEncoder = new TextEncoder()

/**
 * Serialize one PNG chunk (`length || type || data || crc32(type+data)`).
 * Returns a fresh buffer so callers can pipeline writes without aliasing.
 */
export function encodeChunk(type: string, data: Uint8Array = new Uint8Array(0)): Buffer {
  if (type.length !== 4) throw new RangeError(`PNG chunk type must be 4 bytes, got ${type.length}`)
  const typeBytes = textEncoder.encode(type)
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.set(typeBytes, 4)
  out.set(data, 8)
  const checksum = crc32(out, 4, 8 + data.length)
  out.writeUInt32BE(checksum, 8 + data.length)
  return out
}

export function encodeIhdr({ width, height, bitDepth, colorType, interlace }: IhdrData): Buffer {
  if (!Number.isSafeInteger(width) || width <= 0 || width > 0xffffffff) {
    throw new RangeError(`Invalid PNG width: ${width}`)
  }
  if (!Number.isSafeInteger(height) || height <= 0 || height > 0xffffffff) {
    throw new RangeError(`Invalid PNG height: ${height}`)
  }
  const data = Buffer.allocUnsafe(13)
  data.writeUInt32BE(width, 0)
  data.writeUInt32BE(height, 4)
  data[8] = bitDepth
  data[9] = colorType
  data[10] = 0 // compression method: deflate
  data[11] = 0 // filter method: adaptive filtering
  data[12] = interlace
  return encodeChunk('IHDR', data)
}

export const IEND_CHUNK = encodeChunk('IEND')

export interface ParsedChunk {
  type: string
  /** Position of the chunk data within the source buffer. */
  dataOffset: number
  dataLength: number
}

/**
 * Walk the chunks of an in-memory PNG header region. Only the bytes needed to
 * locate chunk boundaries are touched; IDAT payloads stay where they are and
 * are streamed later by the caller.
 */
export function parsePngChunks(buffer: Uint8Array): ParsedChunk[] {
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) throw new Error('Not a PNG file (bad signature)')
  }
  const chunks: ParsedChunk[] = []
  let offset = PNG_SIGNATURE.length
  while (offset + 8 <= buffer.length) {
    const dataLength =
      (buffer[offset] << 24) | (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3]
    const type = String.fromCharCode(buffer[offset + 4], buffer[offset + 5], buffer[offset + 6], buffer[offset + 7])
    const dataOffset = offset + 8
    const end = dataOffset + dataLength + 4
    if (end > buffer.length) throw new Error('Truncated PNG chunk table')
    const storedCrc =
      (buffer[end - 4] << 24) | (buffer[end - 3] << 16) | (buffer[end - 2] << 8) | buffer[end - 1]
    const actualCrc = crc32(buffer, offset + 4, dataOffset + dataLength)
    if ((storedCrc >>> 0) !== actualCrc) throw new Error(`CRC mismatch in PNG chunk ${type}`)
    chunks.push({ type, dataOffset, dataLength })
    offset = end
    if (type === 'IEND') break
  }
  if (chunks.length === 0 || chunks[0].type !== 'IHDR') throw new Error('PNG missing IHDR')
  return chunks
}

export function decodeIhdr(data: Uint8Array, offset: number): IhdrData {
  if (data.length < offset + 13) throw new Error('IHDR too short')
  const readUInt32BE = (pos: number) =>
    ((data[pos] << 24) | (data[pos + 1] << 16) | (data[pos + 2] << 8) | data[pos + 3]) >>> 0
  const ihdr: IhdrData = {
    width: readUInt32BE(offset),
    height: readUInt32BE(offset + 4),
    bitDepth: data[offset + 8],
    colorType: data[offset + 9] as PngColorType,
    interlace: data[offset + 12] as 0 | 1,
  }
  if (ihdr.bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${ihdr.bitDepth}`)
  if (ihdr.colorType !== 6) throw new Error(`Only RGBA (color type 6) PNGs are supported, got ${ihdr.colorType}`)
  if (ihdr.interlace !== 0) throw new Error('Interlaced PNGs are not supported')
  return ihdr
}
