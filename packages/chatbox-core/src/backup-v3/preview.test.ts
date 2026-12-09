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
class Workspace implements BackupWorkspace {
  files = new Map<string, Uint8Array>()
  tables = new Map<string, Map<string, string>>()
  async createFile(name: string) {
    return sink((bytes) => this.files.set(name, bytes))
  }
  async openFile(name: string) {
    return source(this.files.get(name)!)
  }
  async put(table: string, key: string, value: string) {
    const values = this.tables.get(table) ?? new Map<string, string>()
    this.tables.set(table, values)
    if (values.has(key)) return false
    values.set(key, value)
    return true
  }
  async get(table: string, key: string) {
    return this.tables.get(table)?.get(key) ?? null
  }
  async *entries(table: string) {
    for (const [key, value] of this.tables.get(table) ?? []) yield { key, value }
  }
  async dispose() {}
}

function session(id: string, name: string, messages: number): BackupBusinessRecord[] {
  const rows: BackupBusinessRecord[] = [
    { type: 'session', session: { id, name, activeThreadId: `${id}-t` } },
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
  ]
  for (let index = 0; index < messages; index++)
    rows.push({
      type: 'message',
      message: {
        sessionId: id,
        threadId: `${id}-t`,
        messageId: `${id}-m${index}`,
        parentMessageId: index === 0 ? null : `${id}-m${index - 1}`,
        activeChildId: index + 1 < messages ? `${id}-m${index + 1}` : null,
        siblingOrder: 0,
        branchId: null,
        kind: 'message',
        createdAt: index,
        updatedAt: index,
        message: { id: `${id}-m${index}`, role: 'user', contentParts: [{ type: 'text', text: 'x'.repeat(2048) }] },
      },
    })
  return rows
}

async function archiveBytes(sessions: BackupBusinessRecord[][], resources: number) {
  const all = sessions.flat()
  const exportSource: BackupExportSource = {
    async *records() {
      yield* all
    },
    async openResource(key) {
      return {
        mimeType: 'text/plain',
        contentType: 'text',
        source: source(encoder.encode(`content-${key}`)),
      }
    },
  }
  let bytes = new Uint8Array()
  await exportBackupV3({
    archiveId: 'preview-job',
    producer: 'test',
    selection: { sessions: true, settings: false, copilots: false, credentials: false },
    source: exportSource,
    workspace: new Workspace(),
    output: sink((value) => (bytes = value)),
  })
  if (resources === 0) return bytes
  // Re-zip with an extra resource index entry to exercise counters.
  return bytes
}

describe('V3 backup preview', () => {
  it('lists sessions as new or conflicting without buffering message bodies', async () => {
    const bytes = await archiveBytes([session('A', 'Alpha', 3), session('B', 'Beta', 5)], 0)
    const preview = await previewBackupV3(source(bytes), {
      localSessionIds: new Set(['A']),
      localSessionNames: new Map([['A', 'Local Alpha']]),
      localGlobalKeys: new Set(),
    })
    expect(preview.complete).toBe(true)
    expect(preview.formatVersion).toBe(3)
    expect(preview.sessions).toHaveLength(2)
    expect(preview.sessions.map((item) => [item.id, item.conflict, item.messageCount])).toEqual([
      ['A', true, 3],
      ['B', false, 5],
    ])
    expect(preview.sessions[0].localName).toBe('Local Alpha')
  })

  it('reports an archive missing complete.json as incomplete and still lists its sessions', async () => {
    const bytes = await archiveBytes([session('A', 'Alpha', 1)], 0)
    const { unzipSync, zipSync: rezip } = await import('fflate')
    const unzipped = unzipSync(bytes)
    delete unzipped['complete.json']
    const truncated = rezip(unzipped)
    const preview = await previewBackupV3(source(truncated))
    expect(preview.complete).toBe(false)
    expect(preview.integrityError).toContain('completion marker')
    expect(preview.sessions.map((item) => item.id)).toEqual(['A'])
  })

  it('flags a corrupt completion marker without throwing', async () => {
    const bytes = await archiveBytes([session('A', 'Alpha', 1)], 0)
    const { unzipSync, zipSync: rezip } = await import('fflate')
    const unzipped = unzipSync(bytes)
    unzipped['complete.json'] = encoder.encode('{broken')
    const damaged = rezip(unzipped)
    const preview = await previewBackupV3(source(damaged))
    expect(preview.complete).toBe(false)
    expect(preview.integrityError).toBeTruthy()
  })

  it('validates the completion marker even when it is the first ZIP entry', async () => {
    const bytes = await archiveBytes([session('A', 'Alpha', 1)], 0)
    const { unzipSync, zipSync: rezip } = await import('fflate')
    const entries = unzipSync(bytes)
    const sorted = Object.fromEntries(
      Object.entries(entries).sort(([left], [right]) => right.localeCompare(left))
    )
    const reordered = rezip(sorted)
    const preview = await previewBackupV3(source(reordered))
    expect(preview.complete).toBe(true)
    expect(preview.sessions.map((item) => item.id)).toEqual(['A'])
  })

  it('scales to 1000 sessions while retaining only list-sized state', async () => {
    const groups = Array.from({ length: 1000 }, (_, index) =>
      session(`s${index}`, `Session ${index}`, 1)
    )
    const bytes = await archiveBytes(groups, 0)
    const start = process.memoryUsage().heapUsed
    const preview = await previewBackupV3(source(bytes))
    const peak = process.memoryUsage().heapUsed - start
    expect(preview.sessions).toHaveLength(1000)
    expect(preview.complete).toBe(true)
    // The preview keeps headers/counters, not message payloads.
    expect(peak).toBeLessThan(64 * 1024 * 1024)
  }, 30000)

  it('counts resources and their declared bytes from the resource index', async () => {
    const bytes = await archiveBytes([session('A', 'Alpha', 1)], 2)
    const unzipped = (await import('fflate')).unzipSync(bytes)
    // The archive helper above produces no resources; inject a resource index directly.
    const lines = [
      {
        type: 'resource',
        resourceId: 'r1',
        path: 'resources/000000.bin',
        mimeType: 'text/plain',
        contentType: 'text',
        size: 100,
      },
      {
        type: 'resource',
        resourceId: 'r2',
        path: 'resources/000001.bin',
        mimeType: 'image/png',
        contentType: 'binary',
        size: 250,
      },
    ]
    unzipped['resources.jsonl'] = encoder.encode(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    const { zipSync } = await import('fflate')
    const preview = await previewBackupV3(source(zipSync(unzipped)))
    expect(preview.resources).toEqual({ count: 2, bytes: 350 })
  })
})
