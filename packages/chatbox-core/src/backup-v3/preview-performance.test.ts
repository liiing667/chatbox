import { describe, expect, it } from 'vitest'
import { exportBackupV3, previewBackupV3 } from './index'
import type { BackupBusinessRecord, BackupExportSource, BackupWorkspace } from './types'
import type { ByteSink, ClosableByteSource } from '../io'

const encoder = new TextEncoder()
function source(bytes: Uint8Array): ClosableByteSource {
  return {
    size: bytes.length,
    readBytes: async (offset, length) => bytes.slice(offset, offset + length),
    close: async () => {},
  }
}
function sink(finish: (bytes: Uint8Array) => void): ByteSink {
  const parts: Uint8Array[] = []
  return {
    write: async (part) => parts.push(part.slice()),
    abort: async () => {
      parts.length = 0
    },
    close: async () => {
      const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
      let offset = 0
      for (const part of parts) {
        bytes.set(part, offset)
        offset += part.length
      }
      finish(bytes)
    },
  }
}
const sharedFiles = new Map<string, Uint8Array>()
const sharedTables = new Map<string, Map<string, string>>()
class WS implements BackupWorkspace {
  files = sharedFiles
  tables = sharedTables
  async createFile(name: string) {
    return sink((bytes) => this.files.set(name, bytes))
  }
  async openFile(name: string) {
    const bytes = this.files.get(name)
    if (!bytes) throw new Error(`missing file ${name}`)
    return source(bytes)
  }
  async put(table: string, key: string, value: string) {
    const values = this.tables.get(table) ?? new Map<string, string>()
    this.tables.set(table, values)
    if (values.has(key)) return false
    values.set(key, value)
    return true
  }
  async get() {
    return null
  }
  async *entries(table: string) {
    for (const [key, value] of this.tables.get(table) ?? []) yield { key, value }
  }
  async dispose() {}
}

describe('preview performance', () => {
  it('previews 1000 sessions within one second', async () => {
    const groups: BackupBusinessRecord[][] = []
    for (let i = 0; i < 1000; i++) {
      const id = `s${i}`
      groups.push([
        { type: 'session', session: { id, name: `Session ${i}`, activeThreadId: `${id}-t` } },
        {
          type: 'thread',
          thread: {
            sessionId: id,
            threadId: `${id}-t`,
            threadOrder: -1,
            name: null,
            rootMessageId: null,
            createdAt: 0,
            compactionPoints: [],
          },
        },
        {
          type: 'message',
          message: {
            sessionId: id,
            threadId: `${id}-t`,
            messageId: `${id}-m`,
            parentMessageId: null,
            activeChildId: null,
            siblingOrder: 0,
            branchId: null,
            kind: 'message',
            createdAt: 0,
            updatedAt: 0,
            message: { id: `${id}-m`, role: 'user', contentParts: [{ type: 'text', text: 'hello' }] },
          },
        },
      ])
    }
    const all = groups.flat()
    const exportSource: BackupExportSource = {
      async *records() {
        yield* all
      },
      async openResource() {
        return null
      },
    }
    let bytes = new Uint8Array()
    await exportBackupV3({
      archiveId: 'perf',
      producer: 't',
      selection: { sessions: true, settings: false, copilots: false, credentials: false },
      source: exportSource,
      workspace: new WS(),
      output: sink((value) => (bytes = value)),
    })
    const start = performance.now()
    const preview = await previewBackupV3(source(bytes))
    const elapsed = performance.now() - start
    expect(preview.sessions).toHaveLength(1000)
    expect(preview.complete).toBe(true)
    expect(elapsed).toBeLessThan(1000)
  }, 30000)
})
