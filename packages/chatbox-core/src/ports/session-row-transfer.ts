import type { MessageRow, MessageRowMetadata, SessionRecordV2, ThreadRow } from '../session/session-tree/types'
import type { Message } from '../types/session'
import type { SessionRowCommit } from './session-row-store'

export type SessionStoredRow = { kind: 'thread'; thread: ThreadRow } | { kind: 'message'; message: MessageRow }

export interface SessionRowImportIssue {
  action: 'skipped' | 'repaired'
  entity: 'session' | 'thread' | 'message'
  id: string
  reason: string
}

export type SessionRowImportIssueHandler = (issue: SessionRowImportIssue) => void

export interface SessionRowImportPreparation {
  /** Rows remaining in the candidate; skipped-row callbacks count discarded input rows separately. */
  messageCount: number
  threadCount: number
  /** Replacing an existing session with a candidate whose messages were all unusable is unsafe. */
  skipSession: boolean
}

export function sessionImportCandidateId(jobId: string, sessionId: string): string {
  return `import:${JSON.stringify([jobId, sessionId])}`
}

export interface SessionRowIterationRequest {
  sessionId: string
  threadId?: string
  expectedRevision?: number
  /** Export reads assume the caller keeps the source idle; revision reads detect changes between pages. */
  consistency?: 'revision' | 'export'
  signal?: AbortSignal
}

/**
 * Metadata-only row iteration. Used by storage-native copy paths so message
 * bodies never have to enter the JavaScript context merely to be duplicated.
 */
export interface SessionRowMetadataIterationRequest {
  sessionId: string
  threadId?: string
  expectedRevision?: number
  signal?: AbortSignal
}

export type SessionRowMetadataItem =
  | { kind: 'thread'; thread: ThreadRow }
  | { kind: 'message'; message: MessageRowMetadata }

export interface SessionNativeCopyMessage {
  /** Body read from this source row; empty for an appended marker message. */
  sourceMessageId: string
  row: MessageRowMetadata
  /**
   * Replacement body. Used only for small rows that need an explicit snapshot
   * rewrite (interrupted streaming messages or an appended fork marker).
   */
  message?: Message
}

/**
 * Duplicates a complete or single-thread row set inside the storage engine.
 * The driver may read message bodies internally to copy them, but must not
 * return those bodies to the caller.
 */
export interface SessionRowsNativeCopyRequest {
  sourceSessionId: string
  sourceThreadId?: string
  sourceExpectedRevision: number
  targetCommit: SessionRowCommit
  targetExpectedRevision: number | null
  threads: ThreadRow[]
  messages: SessionNativeCopyMessage[]
  /** Source rows excluded by fork-marker normalization. */
  excludedMessageIds?: string[]
}

/** A bounded writer for one invisible session candidate. */
export interface SessionRowWriter {
  appendThread(thread: ThreadRow): Promise<void>
  appendMessage(message: MessageRow): Promise<void>
  /** Publishes rows and commit metadata atomically. */
  publish(): Promise<void>
  /** Discards unpublished rows; does not undo a successful publication. */
  dispose(): Promise<void>
}

/** Hidden candidate rows with one in-memory lifecycle owner. */
export interface SessionRowImportWriter extends SessionRowWriter {
  readonly candidateId: string
  readonly record: SessionRecordV2
  appendRows(rows: readonly SessionStoredRow[], onIssue?: SessionRowImportIssueHandler): Promise<void>
  /** Repairs relationships; reuses internal fork projections only while the candidate remains unchanged. */
  prepare(
    onIssue?: SessionRowImportIssueHandler,
    forks?: ReadonlyMap<string, NonNullable<MessageRow['fork']>>
  ): Promise<SessionRowImportPreparation | void>
}

export interface SessionRowTransferPort {
  /** Reads the published export header once, assuming the caller keeps the source idle. */
  readExportCommit(sessionId: string): Promise<SessionRowCommit | null>
  /** Threads precede complete messages. Revision consistency is the default. */
  iterateRows(request: SessionRowIterationRequest): AsyncIterable<SessionStoredRow>
  /** Threads precede complete metadata rows; never loads message bodies. */
  iterateRowMetadata?(request: SessionRowMetadataIterationRequest): AsyncIterable<SessionRowMetadataItem>
  /** Storage-native duplicate; optional drivers fall back to stageRows + iterateRows. */
  copyRowsNative?(request: SessionRowsNativeCopyRequest): Promise<void>
  /** Stages internal rows and checks the expected revision when publishing. */
  stageRows(commit: SessionRowCommit, expectedRevision: number | null): Promise<SessionRowWriter>
  /** Replaces a session atomically, allocating its next revision during publication. */
  stageImportRows?(record: SessionRecordV2, jobId: string): Promise<SessionRowImportWriter>
  /** Removes candidate data directly, including candidates abandoned by a stopped import. */
  disposeImportRows?(candidateId: string): Promise<void>
}
