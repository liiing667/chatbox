import { previewBackupV3 } from '../backup-v3/preview'
import type { BackupPreview, BackupPreviewSession, PreviewBackupOptions } from '../backup-v3/types'
import type { ByteSource } from '../io'
import { throwIfAborted } from '../utils/abort'
import { isZip, readV1, readV2, zipManifest, type LegacyInput } from './readers'

function legacyGlobals(input: LegacyInput, localGlobalKeys: ReadonlySet<string>) {
  const keys = [...input.globals.keys()].filter((key) => localGlobalKeys.has(key))
  return {
    settings: input.selection.settings,
    copilots: input.selection.copilots,
    credentials: input.selection.credentials,
    keys,
  }
}

async function previewLegacy(input: LegacyInput, options: PreviewBackupOptions): Promise<BackupPreview> {
  const localIds = options.localSessionIds ?? new Set<string>()
  const localNames = options.localSessionNames ?? new Map<string, string>()
  const sessions: BackupPreviewSession[] = []
  let resourceCount = 0
  let resourceBytes = 0
  await input.readResources(
    async (resource) => {
      resourceCount++
      resourceBytes += resource.size
    },
    () => {}
  )
  await input.readSessions(
    async (session) => {
      const value = session.value as {
        id?: unknown
        name?: unknown
        messages?: unknown[]
        createTime?: number
        updatedAt?: number
      }
      const id = session.expectedId ?? (typeof value.id === 'string' ? value.id : undefined)
      if (!id) return
      const conflict = localIds.has(id)
      sessions.push({
        id,
        name: typeof value.name === 'string' ? value.name : id,
        messageCount: Array.isArray(value.messages) ? value.messages.length : 0,
        updatedAt:
          typeof value.updatedAt === 'number'
            ? value.updatedAt
            : typeof value.createTime === 'number'
              ? value.createTime
              : 0,
        conflict,
        localName: conflict ? localNames.get(id) : undefined,
      })
    },
    () => {}
  )
  return {
    formatVersion: input.formatVersion,
    archiveId: `legacy-v${input.formatVersion}`,
    sessions,
    resources: { count: resourceCount, bytes: resourceBytes },
    globals: legacyGlobals(input, options.localGlobalKeys ?? new Set()),
    // Legacy formats are self-describing JSON/ZIP payloads; streaming readers validate
    // every consumed entry during the actual staging import.
    complete: true,
  }
}

/** Format-independent preview: never mutates local data and only retains list-sized metadata. */
export async function previewBackup(source: ByteSource, options: PreviewBackupOptions = {}): Promise<BackupPreview> {
  throwIfAborted(options.signal)
  if (await isZip(source)) {
    const manifest = await zipManifest(source, options)
    if ((manifest as { formatVersion?: number }).formatVersion === 3)
      return previewBackupV3(source, options)
    return previewLegacy(await readV2(source, manifest, options), options)
  }
  return previewLegacy(await readV1(source, options), options)
}
