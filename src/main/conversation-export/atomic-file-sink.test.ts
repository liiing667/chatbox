import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AtomicFileSink } from './atomic-file-sink'

describe('AtomicFileSink', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'chatbox-atomic-test-'))
  })
  afterEach(async () => {
    for (const entry of await readdir(dir)) {
      await rm(path.join(dir, entry), { force: true })
    }
  })

  it('publishes the file only after close and leaves no temp file behind', async () => {
    const destination = path.join(dir, 'image.png')
    const sink = new AtomicFileSink({ destinationPath: destination })
    await sink.write(Buffer.from('abc'))
    expect(existsSync(destination)).toBe(false)
    await sink.close()
    expect(await readFile(destination, 'utf8')).toBe('abc')
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toHaveLength(0)
  })

  it('does not overwrite an existing file when the export is discarded', async () => {
    const destination = path.join(dir, 'keep.png')
    await writeFile(destination, 'original')
    const sink = new AtomicFileSink({ destinationPath: destination })
    await sink.write(Buffer.from('half-written'))
    await sink.discard()
    expect(await readFile(destination, 'utf8')).toBe('original')
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toHaveLength(0)
  })

  it('keeps the destination absent when nothing was ever written', async () => {
    const destination = path.join(dir, 'empty.png')
    const sink = new AtomicFileSink({ destinationPath: destination })
    await sink.discard()
    expect(existsSync(destination)).toBe(false)
  })

  it('rejects writes after close', async () => {
    const sink = new AtomicFileSink({ destinationPath: path.join(dir, 'x.png') })
    await sink.write(Buffer.from('1'))
    await sink.close()
    await expect(sink.write(Buffer.from('2'))).rejects.toThrow(/closed/)
  })
})
