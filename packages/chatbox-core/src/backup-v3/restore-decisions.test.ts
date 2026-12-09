import { describe, expect, it } from 'vitest'
import { zipSync } from 'fflate'
import { importBackupV3 } from './archive'
import type {
  BackupBusinessRecord,
  BackupImportSummary,
  BackupImportTarget,
  BackupResourceRecord,
  BackupSessionDecision,
  BackupWorkspace,
} from './types'
import type { ByteSink, ClosableByteSource } from '../io'

const encoder = new TextEncoder()
const manifest = {
  format: 'chatbox-backup' as const,
  formatVersion: 3 as const,
  layout: 'rows' as const,
  archiveId: 'decisions-job',
  createdAt: '2026-12-01T00:00:00Z',
  producer: 'test',
  selection: { sessions: true, settings: false, copilots: false, credentials: false },
}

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
  tables = new Map<string, Map<string, string>>()
  async createFile(): Promise<ByteSink> {
    throw new Error('Unexpected temporary file')
  }
  async openFile(): Promise<ClosableByteSource> {
    throw new Error('Unexpected temporary file')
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
  async delete(table: string, key: string) {
    return this.tables.get(table)?.delete(key) ?? false
  }
  async *entries(table: string) {
    for (const [key, value] of this.tables.get(table) ?? []) yield { key, value }
  }
  async dispose() {}
}
class Target implements BackupImportTarget {
  records: BackupBusinessRecord[] = []
  resources = new Map<string, Uint8Array>()
  published = false
  async begin() {}
  async appendRecords(records: BackupBusinessRecord[]) {
    this.records.push(...records)
  }
  async createResource(resource: BackupResourceRecord) {
    return sink((bytes) => this.resources.set(resource.resourceId, bytes))
  }
  async prepare() {}
  async commit() {
    this.published = true
  }
  getSummary(): BackupImportSummary {
    return {
      importedSessions: this.records.filter((row) => row.type === 'session').length,
      importedMessages: this.records.filter((row) => row.type === 'message').length,
      importedResources: this.resources.size,
      importedGlobals: 0,
      skippedRecords: 0,
    }
  }
  async cleanup() {}
}

function session(id: string, name: string): BackupBusinessRecord[] {
  return [
    { type: 'session', session: { id, name, activeThreadId: `${id}-t` } },
    {
      type: 'thread',
      thread: {
        sessionId: id,
        threadId: `${id}-t`,
        threadOrder: -1,
        name: null,
        rootMessageId: `${id}-m`,
        createdAt: 1,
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
        createdAt: 1,
        updatedAt: 1,
        message: { id: `${id}-m`, role: 'user', contentParts: [{ type: 'text', text: name }] },
      },
    },
  ]
}
function archive(sessions: BackupBusinessRecord[][]): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    'manifest.json': encoder.encode(JSON.stringify(manifest)),
    'resources.jsonl': new Uint8Array(),
  }
  for (const rows of sessions) {
    const id = rows[0].type === 'session' ? rows[0].session.id : 'unknown'
    entries[`sessions/${id}.jsonl`] = encoder.encode(rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  }
  entries['complete.json'] = encoder.encode(JSON.stringify({ archiveId: manifest.archiveId }))
  return zipSync(entries)
}
const sessionIds = (target: Target) =>
  target.records
    .filter((row): row is Extract<BackupBusinessRecord, { type: 'session' }> => row.type === 'session')
    .map((row) => row.session.id)

describe('per-session restore decisions', () => {
  it('skips excluded and keep-local sessions while importing the rest', async () => {
    const bytes = archive([session('A', 'alpha'), session('B', 'beta'), session('C', 'gamma')])
    const target = new Target()
    const decisions = new Map<string, BackupSessionDecision>([
      ['A', 'keep-local'],
      ['B', 'use-backup'],
    ])
    await importBackupV3({
      source: source(bytes),
      workspace: new Workspace(),
      target,
      selection: { excludedSessionIds: new Set(['C']), sessionDecisions: decisions },
    })
    expect(target.published).toBe(true)
    expect(sessionIds(target)).toEqual(['B'])
  })

  it('rewrites every row identity when saving a copy', async () => {
    const bytes = archive([session('A', 'alpha')])
    const target = new Target()
    await importBackupV3({
      source: source(bytes),
      workspace: new Workspace(),
      target,
      selection: { sessionDecisions: new Map([['A', 'save-copy']]) },
      generateCopyId: () => 'A-copy-id',
    })
    const ids = sessionIds(target)
    expect(ids).toEqual(['A-copy-id'])
    const header = target.records.find((row) => row.type === 'session')
    expect(header?.type === 'session' && header.session.name).toBe('alpha (copy)')
    expect(
      target.records
        .filter((row) => row.type === 'thread' || row.type === 'message')
        .map((row) => (row.type === 'thread' ? row.thread.sessionId : row.message.sessionId))
    ).toEqual(['A-copy-id', 'A-copy-id'])
  })

  it('applies decisions independently across multiple conflicting sessions', async () => {
    const bytes = archive([session('A', 'alpha'), session('B', 'beta')])
    const target = new Target()
    await importBackupV3({
      source: source(bytes),
      workspace: new Workspace(),
      target,
      selection: {
        sessionDecisions: new Map<string, BackupSessionDecision>([
          ['A', 'keep-local'],
          ['B', 'save-copy'],
        ]),
      },
      generateCopyId: (header) => `${header.id}-copy`,
    })
    expect(sessionIds(target)).toEqual(['B-copy'])
  })

  it('never commits when the operation is aborted before completion', async () => {
    const bytes = archive([session('A', 'alpha')])
    const target = new Target()
    const controller = new AbortController()
    controller.abort()
    await expect(
      importBackupV3({
        source: source(bytes),
        workspace: new Workspace(),
        target,
        signal: controller.signal,
      })
    ).rejects.toThrow()
    expect(target.published).toBe(false)
  })
})
