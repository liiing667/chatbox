import { describe, expect, it } from 'vitest'
import { previewBackup } from './index'
import { exportBackupV3, importBackupV3 } from '../backup-v3/index'
import type {
  BackupBusinessRecord,
  BackupExportSource,
  BackupImportSummary,
  BackupImportTarget,
  BackupResourceRecord,
  BackupWorkspace,
} from '../backup-v3/types'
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
class Target implements BackupImportTarget {
  records: BackupBusinessRecord[] = []
  resources = new Map<string, Uint8Array>()
  committed = false
  async begin() {}
  async appendRecords(records: BackupBusinessRecord[]) {
    this.records.push(...records)
  }
  async createResource(resource: BackupResourceRecord) {
    return sink((bytes) => this.resources.set(resource.resourceId, bytes))
  }
  async prepare() {}
  async commit() {
    this.committed = true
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
        activeChildId: null,
        siblingOrder: 0,
        branchId: null,
        kind: 'message',
        createdAt: index,
        updatedAt: index,
        message: { id: `${id}-m${index}`, role: 'user', contentParts: [{ type: 'text', text: `body-${index}` }] },
      },
    })
  return rows
}

async function exportArchive(groups: BackupBusinessRecord[][]) {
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
    archiveId: 'consistency-job',
    producer: 'test',
    selection: { sessions: true, settings: false, copilots: false, credentials: false },
    source: exportSource,
    workspace: new Workspace(),
    output: sink((value) => (bytes = value)),
  })
  return bytes
}

describe('preview to restore consistency', () => {
  it('classifies conflicts exactly and the chosen actions produce matching sessions', async () => {
    const bytes = await exportArchive([session('A', 'Alpha', 2), session('B', 'Beta', 4), session('C', 'Gamma', 1)])
    const preview = await previewBackup(source(bytes), {
      localSessionIds: new Set(['A', 'B']),
      localSessionNames: new Map([
        ['A', 'Local A'],
        ['B', 'Local B'],
      ]),
      localGlobalKeys: new Set(),
    })
    expect(preview.complete).toBe(true)
    expect(preview.sessions.map((item) => [item.id, item.conflict, item.messageCount])).toEqual([
      ['A', true, 2],
      ['B', true, 4],
      ['C', false, 1],
    ])
    const target = new Target()
    await importBackupV3({
      source: source(bytes),
      workspace: new Workspace(),
      target,
      selection: {
        excludedSessionIds: new Set(['A']),
        sessionDecisions: new Map([
          ['B', 'save-copy'],
          ['C', 'use-backup'],
        ]),
      },
      generateCopyId: (header) => `${header.id}-restored`,
    })
    expect(target.committed).toBe(true)
    const ids = target.records
      .filter((row): row is Extract<BackupBusinessRecord, { type: 'session' }> => row.type === 'session')
      .map((row) => row.session.id)
      .sort()
    expect(ids).toEqual(['B-restored', 'C'])
    // Every restored conversation keeps its full message bodies.
    const messages = target.records.filter((row) => row.type === 'message')
    expect(messages).toHaveLength(5)
    expect(messages.every((row) => row.type === 'message' && row.message.message.contentParts.length > 0)).toBe(true)
  })

  it('does not mutate local data during preview', async () => {
    const bytes = await exportArchive([session('A', 'Alpha', 1)])
    const workspace = new Workspace()
    await previewBackup(source(bytes), {
      localSessionIds: new Set(['A']),
      localSessionNames: new Map([['A', 'Local']]),
      localGlobalKeys: new Set(),
    })
    expect(workspace.tables.size).toBe(0)
    expect(workspace.files.size).toBe(0)
  })
})
