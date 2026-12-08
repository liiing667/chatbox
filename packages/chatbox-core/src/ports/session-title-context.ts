import type { Message } from '../types/session'

/** Maximum naming candidates selected from the start of the active causal path. */
export const TITLE_NAMING_MESSAGE_LIMIT = 4

/**
 * Naming only needs the opening of each candidate turn. The historical prompt
 * also keeps the first 100 characters, so a small SQL projection is enough and
 * prevents multi-MiB bodies from crossing the storage boundary.
 */
export const TITLE_CONTEXT_EXCERPT_CODE_POINTS = 512

/** Conservative transport bound for the four bounded excerpt rows plus metadata. */
export const TITLE_CONTEXT_STORAGE_BUDGET_BYTES = 64 * 1024

/** The complete model request for the short naming prompt stays far below 4 KiB. */
export const TITLE_MODEL_REQUEST_BUDGET_BYTES = 4 * 1024

export interface SessionTitleContextRequest {
  sessionId: string
  messageIds: readonly string[]
  expectedRevision?: number
  excerptCodePoints?: number
}

export interface SessionTitleContextExcerpt {
  messageId: string
  role: Message['role']
  /** Bounded leading visible text; never the complete persisted message. */
  text: string
  /** Character length of the text field in the stored message. */
  originalTextLength: number
  truncated: boolean
}

export interface SessionTitleContextPage {
  revision: number
  excerpts: SessionTitleContextExcerpt[]
  responseBytes: number
}
