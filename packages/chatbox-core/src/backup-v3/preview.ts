import { readZipFileEntries, type ByteSource } from '../io'
import { throwIfAborted } from '../utils/abort'
import { backupSessionId, isConfigPath } from './layout'
import { parseBackupManifest } from './schema'
import { decodeJson, decodeJsonLines } from './streams'
import type { BackupManifest, BackupPreview, BackupPreviewSession, PreviewBackupOptions } from './types'

/**
 * Reads only manifest.json, the first header line of each sessions/*.jsonl and the
 * resource index. Message bodies and attachment bytes are never buffered, so a 2 GiB /
 * 1000-conversation archive previews with bounded memory and a single ZIP pass per file.
 */
export async function previewBackupV3(source: ByteSource, options: PreviewBackupOptions = {}): Promise<BackupPreview> {
  const localIds = options.localSessionIds ?? new Set<string>()
  const localNames = options.localSessionNames ?? new Map<string, string>()
  const localGlobalKeys = options.localGlobalKeys ?? new Set<string>()
  let manifest: BackupManifest | undefined
  let complete = false
  let completeArchiveId: unknown
  let integrityError: string | undefined
  const sessions: BackupPreviewSession[] = []
  const globalKeys = new Set<string>()
  let resourceCount = 0
  let resourceBytes = 0

  const fail = (error: unknown) => {
    if (!integrityError) integrityError = error instanceof Error ? error.message : String(error)
  }

  // One bounded pass collects every control file, the resource index and the first
  // header/counters of each conversation, so a 2 GiB archive still previews quickly.
  await readZipFileEntries(
    source,
    async (entry) => {
      try {
        if (entry.path === 'manifest.json') manifest = parseBackupManifest(decodeJson(entry.data, options.codec))
        else if (entry.path === 'complete.json') {
          const marker = decodeJson(entry.data, options.codec) as { archiveId?: unknown }
          completeArchiveId = marker.archiveId
          complete = true
        } else if (isConfigPath(entry.path)) {
          const value = decodeJson(entry.data, options.codec) as Record<string, unknown>
          for (const key of Object.keys(value)) globalKeys.add(key)
        }
      } catch (error) {
        fail(error)
      }
    },
    {
      bounded: true,
      signal: options.signal,
      filter: (path) =>
        path === 'manifest.json' ||
        path === 'complete.json' ||
        isConfigPath(path) ||
        path === 'resources.jsonl' ||
        path.startsWith('sessions/'),
      streamEntry: (path) => path === 'resources.jsonl' || path.startsWith('sessions/'),
      onStreamEntry: async (entry) => {
        try {
          if (entry.path === 'resources.jsonl') {
            for await (const line of decodeJsonLines(entry.data, 16 * 1024 * 1024, options.signal, options.codec)) {
              const record = line.value as { type?: string; size?: number }
              if (record.type !== 'resource') continue
              resourceCount++
              if (typeof record.size === 'number' && Number.isFinite(record.size)) resourceBytes += record.size
            }
            return
          }
          if (!entry.path.startsWith('sessions/')) return
          const id = backupSessionId(entry.path)
          let header: { name?: unknown; updatedAt?: unknown; createdAt?: unknown } | undefined
          let messageCount = 0
          for await (const line of decodeJsonLines(entry.data, 16 * 1024 * 1024, options.signal, options.codec)) {
            const record = line.value as {
              type?: string
              session?: { id?: string; name?: string; updatedAt?: number; createdAt?: number }
            }
            if (record.type === 'session') {
              if (record.session?.id !== id) throw new Error('Conversation header identity does not match its file')
              header = record.session
            } else if (record.type === 'message') messageCount++
          }
          if (!header) throw new Error(`Conversation header is missing: ${id}`)
          const conflict = localIds.has(id)
          sessions.push({
            id,
            name: typeof header.name === 'string' ? header.name : id,
            messageCount,
            updatedAt:
              typeof header.updatedAt === 'number'
                ? header.updatedAt
                : typeof header.createdAt === 'number'
                  ? header.createdAt
                  : 0,
            conflict,
            localName: conflict ? localNames.get(id) : undefined,
          })
        } catch (error) {
          fail(error)
        }
      },
    }
  ).catch(fail)
  throwIfAborted(options.signal)
  if (!manifest) {
    return {
      formatVersion: 3,
      archiveId: '',
      sessions: [],
      resources: { count: 0, bytes: 0 },
      globals: { settings: false, copilots: false, credentials: false, keys: [] },
      complete: false,
      integrityError: integrityError ?? 'Backup manifest is missing',
    }
  }

  if (!complete && !integrityError) integrityError = 'Backup completion marker is missing'
  if (complete && !integrityError && completeArchiveId !== manifest.archiveId) {
    complete = false
    integrityError = 'Backup archive IDs do not match'
  }
  const keys = [...globalKeys].filter((key) => localGlobalKeys.has(key))
  return {
    formatVersion: 3,
    archiveId: manifest.archiveId,
    createdAt: manifest.createdAt,
    sessions,
    resources: { count: resourceCount, bytes: resourceBytes },
    globals: {
      settings: manifest.selection.settings,
      copilots: manifest.selection.copilots,
      credentials: manifest.selection.credentials,
      keys,
    },
    complete,
    integrityError,
  }
}
