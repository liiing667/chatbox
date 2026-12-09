import type { ByteSink, ByteSource, ClosableByteSource } from '../io'
import type { MessageRow, SessionRowRecord, ThreadRow } from '../session/session-tree/types'

export type BackupSession = Omit<SessionRowRecord, 'storageFormat' | 'rowFormatVersion' | 'rowAuthority'>
export type BackupThread = Omit<ThreadRow, 'activeLeafMessageId' | 'summary' | 'control'>
export type BackupMessage = Omit<MessageRow, 'status' | 'selected' | 'facts' | 'fork'>
export type BackupGlobalCategory =
  | 'settings'
  | 'copilot'
  | 'session-settings'
  | 'folder'
  | 'soul'
  | 'global-memory'
  | 'copilot-memory'
  | 'memory-identities'

export type BackupBusinessRecord =
  | { type: 'session'; session: BackupSession; meta?: { sortOrder: number; createdAt: number } }
  | { type: 'thread'; thread: BackupThread }
  | { type: 'message'; message: BackupMessage }
  | { type: 'global'; category: BackupGlobalCategory; id: string; value: unknown }

export interface BackupResourceRecord {
  type: 'resource'
  resourceId: string
  path: string
  mimeType: string
  contentType: 'text' | 'binary'
  size: number
}
export interface BackupWarningRecord {
  type: 'warning'
  category: string
  objectId: string
  message: string
}
export type BackupRecord = BackupBusinessRecord | BackupResourceRecord | BackupWarningRecord
export interface BackupSelection {
  sessions: boolean
  sessionIds?: readonly string[]
  settings: boolean
  copilots: boolean
  credentials: boolean
}
export interface BackupManifest {
  format: 'chatbox-backup'
  formatVersion: 3
  layout: 'rows'
  archiveId: string
  createdAt: string
  producer: string
  selection: Omit<BackupSelection, 'sessionIds'>
}
export type BackupCounts = Record<BackupRecord['type'], number>
export interface BackupComplete {
  archiveId: string
  counts?: BackupCounts
  resourceBytes?: number
  dataBytes?: number
  entryCount?: number
  uncompressedBytes?: number
}
export type BackupStatistics = Required<BackupComplete>
export interface BackupProgress {
  phase: 'preparing' | 'records' | 'resources' | 'validating' | 'publishing' | 'cleaning' | 'complete'
  records: number
  messages: number
  resources: number
  bytes: number
}
/** Task-scoped disk files and insertion-ordered indexes. put must be atomic insert-if-absent. */
export interface BackupWorkspace {
  createFile(name: string): Promise<ByteSink>
  openFile(name: string): Promise<ClosableByteSource>
  put(table: string, key: string, value: string): Promise<boolean>
  get(table: string, key: string): Promise<string | null>
  /** Removes one catalog entry. Returns false when the key was already absent. */
  delete?(table: string, key: string): Promise<boolean>
  entries(table: string): AsyncIterable<{ key: string; value: string }>
  dispose(): Promise<void>
}
export interface BackupResourceSource {
  mimeType: string
  contentType: 'text' | 'binary'
  source: ClosableByteSource
}
export interface BackupExportSource {
  records(selection: BackupSelection, signal?: AbortSignal): AsyncIterable<BackupBusinessRecord | BackupWarningRecord>
  openResource(key: string, signal?: AbortSignal): Promise<BackupResourceSource | null>
}
export interface BackupImportIssue {
  code: string
  objectId?: string
  sessionId?: string
  message: string
}
export type BackupImportIssueReporter = (issue: BackupImportIssue) => void
export interface BackupImportSummary {
  importedSessions: number
  importedMessages: number
  importedResources: number
  importedGlobals: number
  skippedRecords: number
  /** The backup's settings failed validation; current settings were kept and everything else was imported. */
  settingsSkipped?: boolean
}
export interface BackupImportReport extends BackupImportSummary {
  issueCount: number
  issues: BackupImportIssue[]
}
export interface BackupImportContext {
  /** Exact global storage keys present in an input whose collections are optional. */
  includedGlobalKeys?: readonly string[]
}

/** How a single conversation whose ID already exists locally is handled during restore. */
export type BackupSessionDecision = 'keep-local' | 'use-backup' | 'save-copy'

/** Per-conversation restore choices. Unknown IDs default to importing the backup conversation. */
export type BackupSessionDecisions = ReadonlyMap<string, BackupSessionDecision>

export interface BackupImportSelection extends BackupImportContext {
  /** Session IDs excluded from the restore; their local data stays untouched. */
  excludedSessionIds?: ReadonlySet<string>
  /** Per-session conflict choices applied when the ID already exists on this device. */
  sessionDecisions?: BackupSessionDecisions
}

/** One conversation listed by the preview, classified against the current local data. */
export interface BackupPreviewSession {
  /** Backup conversation ID. A copy is published under a different generated ID. */
  id: string
  name: string
  messageCount: number
  updatedAt: number
  /** True when a local conversation with the same ID already exists. */
  conflict: boolean
  localName?: string
}

export interface BackupPreviewGlobals {
  settings: boolean
  copilots: boolean
  credentials: boolean
  /** Local storage keys that will be overwritten or cleared by the restore. */
  keys: readonly string[]
}

/** Lightweight, read-only inspection result used to build the restore confirmation screen. */
export interface BackupPreview {
  formatVersion: 1 | 2 | 3
  archiveId: string
  createdAt?: string
  sessions: BackupPreviewSession[]
  resources: { count: number; bytes: number }
  globals: BackupPreviewGlobals
  /** True when a completion marker exists and every control file parsed successfully. */
  complete: boolean
  /** Human-readable reason the archive cannot be restored, when complete is false. */
  integrityError?: string
}
/** Projections produced by an internal converter for one complete conversation. */
export interface BackupImportProjections {
  sessionId: string
  forks: ReadonlyMap<string, NonNullable<MessageRow['fork']>>
}
/** The host publishes each complete resource, global value, and session independently. */
export interface BackupImportTarget {
  begin(
    manifest: BackupManifest,
    onIssue?: BackupImportIssueReporter,
    signal?: AbortSignal,
    context?: BackupImportContext
  ): Promise<void>
  appendRecords(records: BackupBusinessRecord[]): Promise<void>
  /** Closing the sink publishes the complete resource atomically. */
  createResource(resource: BackupResourceRecord): Promise<ByteSink>
  /** Finishes global values and the last session. Earlier successful publications remain committed. */
  prepare(projections?: BackupImportProjections): Promise<BackupImportSummary | void>
  getSummary(): BackupImportSummary
  /** Deletes only task-owned temporary data, never previously published values. */
  cleanup(): Promise<void>
  /**
   * Publishes every staged candidate at once. No candidate is visible before this call,
   * so a failed or missing commit (including corrupt archives) never changes local data.
   */
  commit?(): Promise<void>
}

export interface PreviewBackupOptions extends BackupOptions {
  /** Local conversation IDs used to classify entries as new or conflicting. */
  localSessionIds?: ReadonlySet<string>
  /** Local conversation names keyed by ID, for conflict display. */
  localSessionNames?: ReadonlyMap<string, string>
  /** Local global storage keys, used to report which settings will change. */
  localGlobalKeys?: ReadonlySet<string>
}

export interface StagedBackupImportOptions extends ImportBackupV3Options {
  /** Conflict and exclusion choices resolved during the confirmation step. */
  selection?: BackupImportSelection
  /** Generates the destination ID for a "save copy" conversation. */
  generateCopyId?: (session: BackupSession) => Promise<string> | string
  /** Builds the display name for a "save copy" conversation. Defaults to "<name> (copy)". */
  generateCopyName?: (session: BackupSession) => string
}
export interface BackupLimits {
  maxRecordBytes: number
  maxResourceBytes: number
  maxDataBytes: number
  maxGlobalBytes: number
  maxArchiveBytes: number
  maxUncompressedBytes: number
  maxEntries: number
}
export interface BackupCodec {
  /** Strict UTF-8 decoding, rejecting malformed input and stripping one leading BOM. */
  decodeUtf8(bytes: Uint8Array): string
}
export interface BackupOptions {
  signal?: AbortSignal
  onProgress?: (progress: BackupProgress) => void
  limits?: Partial<BackupLimits>
  compressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  codec?: BackupCodec
}
export interface ExportBackupV3Options extends BackupOptions {
  archiveId: string
  createdAt?: string
  producer: string
  selection: BackupSelection
  source: BackupExportSource
  workspace: BackupWorkspace
  output: ByteSink
}
export interface ImportBackupV3Options extends BackupOptions {
  source: ByteSource
  workspace: BackupWorkspace
  target: BackupImportTarget
}
export interface BackupResult {
  manifest: BackupManifest
  complete: BackupStatistics
  cleanupPending: boolean
  refreshPending?: boolean
  importReport?: BackupImportReport
  /** Export only: referenced resources that were absent from local storage and left out of the archive. */
  missingResources?: number
}
