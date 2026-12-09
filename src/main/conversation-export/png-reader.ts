import type { FileHandle } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { decodeIhdr, parsePngChunks, PNG_SIGNATURE, type IhdrData, type ParsedChunk } from './png-chunks'
import { LENGTH_TABLE_CHUNK } from './png-stream-encoder'

export interface PngFileMeta extends IhdrData {
  /** Byte length of one unfiltered RGBA scanline, including its filter byte. */
  filteredRowBytes: number
  /** Byte length of one RGBA scanline without the filter byte. */
  rowBytes: number
}

/** Read IHDR metadata from the fixed-size PNG header region. */
export async function readPngMeta(handle: FileHandle): Promise<PngFileMeta> {
  const probe = Buffer.allocUnsafe(64)
  const { bytesRead } = await handle.read(probe, 0, probe.length, 0)
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (probe[i] !== PNG_SIGNATURE[i]) throw new Error('Not a PNG file (bad signature)')
  }
  const ihdrBlock = Buffer.allocUnsafe(25)
  const read = await handle.read(ihdrBlock, 0, ihdrBlock.length, PNG_SIGNATURE.length)
  if (read.bytesRead < 25) throw new Error('PNG truncated before IHDR')
  const chunks = parsePngChunks(Buffer.concat([Buffer.from(PNG_SIGNATURE), ihdrBlock]))
  const ihdrChunk = chunks.find((chunk) => chunk.type === 'IHDR')
  if (!ihdrChunk) throw new Error('PNG missing IHDR')
  const ihdr = decodeIhdr(ihdrBlock, ihdrChunk.dataOffset - PNG_SIGNATURE.length)
  const rowBytes = ihdr.width * 4
  return { ...ihdr, rowBytes, filteredRowBytes: rowBytes + 1 }
}

/** Walk every chunk on disk without loading IDAT payloads. */
export async function readPngChunkIndex(handle: FileHandle): Promise<ParsedChunk[]> {
  const stat = await handle.stat()
  const chunks: ParsedChunk[] = []
  let offset = PNG_SIGNATURE.length
  while (offset + 8 <= stat.size) {
    const header = Buffer.allocUnsafe(8)
    const headerRead = await handle.read(header, 0, 8, offset)
    if (headerRead.bytesRead < 8) throw new Error('Truncated PNG chunk header')
    const dataLength = header.readUInt32BE(0)
    const type = header.toString('ascii', 4, 8)
    chunks.push({ type, dataOffset: offset + 8, dataLength })
    offset += 12 + dataLength
    if (type === 'IEND') break
  }
  if (chunks.length === 0 || chunks[0].type !== 'IHDR') throw new Error('PNG missing IHDR')
  return chunks
}

/** Read the zlib-member length table written by PngStreamEncoder. */
async function readMemberLengthTable(handle: FileHandle, chunks: ParsedChunk[]): Promise<number[]> {
  const tableChunk = chunks.find((chunk) => chunk.type === LENGTH_TABLE_CHUNK)
  if (!tableChunk) throw new Error(`PNG missing ${LENGTH_TABLE_CHUNK} length table`)
  const buffer = Buffer.allocUnsafe(tableChunk.dataLength)
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, tableChunk.dataOffset)
  if (bytesRead !== buffer.length) throw new Error('Truncated PNG length table')
  if (buffer.length % 4 !== 0) throw new Error('Corrupt PNG length table')
  const lengths: number[] = []
  for (let offset = 0; offset < buffer.length; offset += 4) lengths.push(buffer.readUInt32BE(offset))
  return lengths
}

async function readBytes(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  if (bytesRead !== length) throw new Error(`Short read at offset ${position}`)
  return buffer
}

export interface PngRegion {
  /** RGBA bytes for the requested rows, tightly packed. */
  data: Buffer
  width: number
  startRow: number
  height: number
}

/**
 * Decode a contiguous row range from a PNG without materializing the whole
 * raster. Each zlib member is inflated independently using the encoder's length
 * table; scanlines outside the requested window are discarded as soon as they
 * are produced, so peak heap is O(member + viewer tile), not O(full image).
 *
 * Only filter type 0 (None) scanlines are accepted; any other filter byte
 * raises an explicit error rather than silently producing wrong pixels.
 */
export async function readPngRegion(
  handle: FileHandle,
  meta: PngFileMeta,
  startRow: number,
  rowCount: number
): Promise<PngRegion> {
  if (startRow < 0 || rowCount <= 0 || startRow >= meta.height) {
    throw new RangeError(`Invalid region rows ${startRow}+${rowCount} for height ${meta.height}`)
  }
  const height = Math.min(rowCount, meta.height - startRow)
  const windowEnd = startRow + height
  const chunks = await readPngChunkIndex(handle)
  const memberLengths = await readMemberLengthTable(handle, chunks)
  const idatChunks = chunks.filter((chunk) => chunk.type === 'IDAT')
  const out = Buffer.allocUnsafe(meta.rowBytes * height)

  // Walk members sequentially. Their bytes live across one or more IDAT chunks,
  // so track a global read cursor into the concatenated IDAT payload.
  let idatChunkIndex = 0
  let cursorInChunk = 0
  let globalOffset = 0
  const readFromIdat = async (length: number): Promise<Buffer> => {
    const parts: Buffer[] = []
    let needed = length
    while (needed > 0) {
      const idat = idatChunks[idatChunkIndex]
      if (!idat) throw new Error('IDAT payload shorter than length table')
      const available = idat.dataLength - cursorInChunk
      const take = Math.min(available, needed)
      const part = await readBytes(handle, idat.dataOffset + cursorInChunk, take)
      parts.push(part)
      cursorInChunk += take
      needed -= take
      globalOffset += take
      if (cursorInChunk === idat.dataLength) {
        idatChunkIndex += 1
        cursorInChunk = 0
      }
    }
    return Buffer.concat(parts, length)
  }

  let nextRow = 0
  for (const compressedLength of memberLengths) {
    const compressed = await readFromIdat(compressedLength)
    const member = inflateSync(compressed)
    let memberOffset = 0
    while (memberOffset + meta.filteredRowBytes <= member.length) {
      const filterByte = member[memberOffset]
      if (filterByte !== 0) {
        throw new Error(`Unsupported PNG filter type ${filterByte} on row ${nextRow}`)
      }
      if (nextRow >= startRow && nextRow < windowEnd) {
        const targetIndex = nextRow - startRow
        member.copy(out, targetIndex * meta.rowBytes, memberOffset + 1, memberOffset + 1 + meta.rowBytes)
      }
      memberOffset += meta.filteredRowBytes
      nextRow += 1
    }
    if (memberOffset !== member.length) throw new Error('PNG member did not end on a scanline boundary')
  }
  if (nextRow !== meta.height) {
    throw new Error(`PNG decoded only ${nextRow}/${meta.height} rows`)
  }
  return { data: out, width: meta.width, startRow, height }
}

/** Convenience for full-file decode in tests and short conversations. */
export async function readEntirePng(handle: FileHandle): Promise<PngRegion> {
  const meta = await readPngMeta(handle)
  return readPngRegion(handle, meta, 0, meta.height)
}
