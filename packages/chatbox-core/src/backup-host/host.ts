import { createSessionMetaRecord } from '../application/session/session-metadata'
import { toBackupMessage, toBackupSession, toBackupThread } from '../backup-v3/records'
import type {
  BackupExportSource,
  BackupImportTarget,
  BackupImportIssueReporter,
  BackupImportSummary,
  BackupImportProjections,
} from '../backup-v3/types'
import {
  sessionImportCandidateId,
  type SessionRowImportWriter,
  type SessionRowImportIssueHandler,
  type SessionStoredRow,
} from '../ports/session-row-transfer'
import type { SessionRowRecord } from '../session/session-tree/types'
import { throwIfAborted } from '../utils/abort'
import { exportGlobals, ImportedGlobals } from './globals'
import type { BackupHostOptions } from './types'

const CANDIDATES = 'import-candidates'

async function cleanupCandidates(options: BackupHostOptions, settled?: ReadonlySet<string>): Promise<void> {
  for await (const { value: candidateId } of options.workspace.entries(CANDIDATES)) {
    if (settled?.has(candidateId)) continue
    if (!options.rows.disposeImportRows) throw new Error('Row import cleanup is unavailable')
    await options.rows.disposeImportRows(candidateId)
  }
  await options.resources.cleanup(options.jobId)
}

/** Startup removes abandoned candidates and temporary files while keeping published data. */
export async function cleanupBackupImport(options: BackupHostOptions): Promise<void> {
  await cleanupCandidates(options)
  await options.workspace.dispose()
}

export function createBackupExportSource(
  options: BackupHostOptions,
  { includeGlobals = true }: { includeGlobals?: boolean } = {}
): BackupExportSource {
  return {
    openResource: (key) => options.resources.open(key),
    async *records(selection, signal) {
      if (includeGlobals) yield* exportGlobals(options, selection, signal)
      if (!selection.sessions) return
      const ids = selection.sessionIds ?? options.listSessionIds()
      for await (const sessionId of ids) {
        throwIfAborted(signal)
        const commit = await options.ensureRows(sessionId)
        if (!commit) throw new Error(`Conversation is unavailable: ${sessionId}`)
        const metadata = await options.metadata.getById(sessionId)
        yield {
          type: 'session',
          session: toBackupSession(commit.record),
          ...(metadata ? { meta: { sortOrder: metadata.sortOrder, createdAt: metadata.createdAt } } : {}),
        }
        for await (const row of options.rows.iterateRows({ sessionId, consistency: 'export', signal }))
          yield row.kind === 'thread'
            ? { type: 'thread', thread: toBackupThread(row.thread) }
            : { type: 'message', message: toBackupMessage(row.message) }
      }
    },
  }
}

export function createBackupImportTarget(options: BackupHostOptions): BackupImportTarget {
  const { workspace, storage, rows, resources, jobId } = options
  const settledCandidates = new Set<string>()
  const disposedCandidates = new Set<string>()
  const stagedResources: string[] = []
  const stagedSessions: Array<{
    writer: SessionRowImportWriter
    meta: { sortOrder: number; createdAt: number }
    messageCount: number
  }> = []
  let globals: ImportedGlobals | null = null
  let globalsPrepared = false
  let active: SessionRowImportWriter | null = null
  let activeRecord: SessionRowRecord | null = null
  let activeMeta: { sortOrder: number; createdAt: number } | undefined
  let reportIssue: BackupImportIssueReporter | undefined
  let signal: AbortSignal | undefined
  let committed = false
  const summary: BackupImportSummary = {
    importedSessions: 0,
    importedMessages: 0,
    importedResources: 0,
    importedGlobals: 0,
    skippedRecords: 0,
  }
  let activeMessages = 0,
    activeThreads = 0,
    skippedThreads = 0
  const rowIssue: SessionRowImportIssueHandler = (issue) => {
    if (issue.action === 'skipped') {
      summary.skippedRecords++
      if (issue.entity === 'thread') skippedThreads++
    }
    reportIssue?.({
      code: issue.reason,
      objectId: issue.id,
      sessionId: activeRecord?.id,
      message: `${issue.entity} ${issue.action}: ${issue.reason}`,
    })
  }
  const prepareGlobals = async () => {
    if (!globals) throw new Error('Import has not started')
    if (globalsPrepared) return
    await globals.prepare()
    globalsPrepared = true
  }
  const finishSession = async (projections?: BackupImportProjections) => {
    if (projections && projections.sessionId !== activeRecord?.id)
      throw new Error('Import projections do not match the active conversation')
    if (!active) return
    throwIfAborted(signal)
    const prepared = await active.prepare(rowIssue, projections?.forks)
    if (prepared?.skipSession || (activeMessages > 0 && prepared?.messageCount === 0)) {
      summary.skippedRecords += 1 + activeThreads - skippedThreads
      reportIssue?.({
        code: 'unusable-session',
        objectId: active.record.id,
        sessionId: active.record.id,
        message: 'The conversation was skipped because none of its messages could be restored.',
      })
      await active.dispose()
      settledCandidates.add(active.candidateId)
      disposedCandidates.add(active.candidateId)
    } else {
      settledCandidates.add(active.candidateId)
      // Keep the prepared candidate invisible until the whole archive validates and commit() runs.
      stagedSessions.push({
        writer: active,
        meta: activeMeta ?? { sortOrder: -Date.now(), createdAt: Date.now() },
        messageCount: prepared?.messageCount ?? activeMessages,
      })
    }
    activeMessages = activeThreads = skippedThreads = 0
    active = null
    activeRecord = null
    activeMeta = undefined
  }
  const publishSession = async (entry: (typeof stagedSessions)[number]) => {
    throwIfAborted(signal)
    await entry.writer.publish()
    settledCandidates.add(entry.writer.candidateId)
    await workspace.delete?.(CANDIDATES, entry.writer.record.id)
    summary.importedSessions++
    const record = entry.writer.record
    summary.importedMessages += entry.messageCount
    try {
      await options.metadata.createMany([createSessionMetaRecord(record, entry.meta.sortOrder, entry.meta.createdAt)])
    } catch (error) {
      const message =
        'Conversation data was saved, but its list could not be updated. Use Recover Conversation List in settings.'
      reportIssue?.({ code: 'session-projection', objectId: record.id, sessionId: record.id, message })
      throw new AggregateError([error], message)
    }
  }
  return {
    async begin(manifest, onIssue, abortSignal, context) {
      if (!rows.stageImportRows || !rows.disposeImportRows) throw new Error('Row import is unavailable')
      signal = abortSignal
      reportIssue = onIssue
      throwIfAborted(signal)
      globals = new ImportedGlobals(manifest, storage, context)
    },
    async appendRecords(records) {
      let batch: SessionStoredRow[] = []
      const flush = async () => {
        throwIfAborted(signal)
        if (batch.length && active) await active.appendRows(batch, rowIssue)
        batch = []
      }
      for (const entry of records) {
        throwIfAborted(signal)
        if (entry.type === 'global') {
          if (active || !globals || globalsPrepared) throw new Error('Global records must precede conversations')
          if (!globals.append(entry)) {
            summary.skippedRecords++
            summary.settingsSkipped = true
            reportIssue?.({
              code: 'invalid-settings',
              objectId: entry.id,
              message: 'Settings in the backup are invalid and were skipped. Current settings were kept.',
            })
          }
        } else if (entry.type === 'session') {
          await flush()
          await finishSession()
          await prepareGlobals()
          const record: SessionRowRecord = {
            ...entry.session,
            storageFormat: 'rows',
            rowFormatVersion: 3,
            rowAuthority: 1,
          }
          if (record.settings?.sessionPromptContextSnapshot && globals)
            record.settings = {
              ...record.settings,
              sessionPromptContextSnapshot: globals.snapshot(record.settings.sessionPromptContextSnapshot, record),
            }
          activeMeta = entry.meta
          if (!activeMeta) {
            const metadata = await options.metadata.getById(record.id)
            activeMeta = metadata ? { sortOrder: metadata.sortOrder, createdAt: metadata.createdAt } : undefined
          }
          const candidateId = sessionImportCandidateId(jobId, record.id)
          if (!(await workspace.put(CANDIDATES, record.id, candidateId))) throw new Error('Duplicate import session')
          if (!rows.stageImportRows) throw new Error('Row import is unavailable')
          active = await rows.stageImportRows(record, jobId)
          activeRecord = record
        } else {
          const sessionId = entry.type === 'thread' ? entry.thread.sessionId : entry.message.sessionId
          if (!active || !activeRecord || activeRecord.id !== sessionId || !globals)
            throw new Error('Conversation rows must follow their header')
          if (entry.type === 'thread') {
            activeThreads++
            batch.push({
              kind: 'thread',
              thread: {
                ...entry.thread,
                activeLeafMessageId: null,
                ...(entry.thread.sessionPromptContextSnapshot
                  ? {
                      sessionPromptContextSnapshot: globals.snapshot(
                        entry.thread.sessionPromptContextSnapshot,
                        activeRecord
                      ),
                    }
                  : {}),
              },
            })
          } else {
            activeMessages++
            batch.push({
              kind: 'message',
              message: { ...entry.message, status: 'settled', message: globals.message(entry.message.message) },
            })
          }
        }
      }
      await flush()
    },
    async createResource(resource) {
      throwIfAborted(signal)
      const candidate = await resources.stage(jobId, resource)
      let closed = false
      return {
        write: (bytes) => candidate.write(bytes),
        abort: () => (closed ? Promise.resolve() : candidate.abort()),
        async close() {
          if (closed) return
          await candidate.close()
          throwIfAborted(signal)
          // The finished file stays in the job's candidate area until commit().
          stagedResources.push(resource.resourceId)
          closed = true
          summary.importedResources++
        },
      }
    },
    async prepare(projections) {
      await finishSession(projections)
      await prepareGlobals()
      return { ...summary }
    },
    async commit() {
      if (committed) return
      throwIfAborted(signal)
      if (!globalsPrepared) await prepareGlobals()
      const values = globals ? await globals.prepare() : new Map<string, unknown>()
      // Globals, resources and rows all publish only after the archive fully validated.
      for (const [key, value] of values) {
        throwIfAborted(signal)
        await storage.set(key, value)
      }
      summary.importedGlobals = values.size
      for (const key of stagedResources) {
        throwIfAborted(signal)
        await resources.publish(jobId, key)
      }
      for (const entry of stagedSessions) await publishSession(entry)
      committed = true
    },
    getSummary: () => ({ ...summary }),
    // Before a successful commit every candidate is still temporary and must be removed,
    // including fully prepared ones; explicitly disposed candidates no longer exist.
    cleanup: () => cleanupCandidates(options, committed ? settledCandidates : disposedCandidates),
  }
}
