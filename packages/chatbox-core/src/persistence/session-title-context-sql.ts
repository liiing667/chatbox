import { SessionRowConflictError } from '../ports/session-row-store'
import type { SessionRowSqlBindValue, SessionRowSqlDatabase } from './session-row-sql'
import {
  TITLE_CONTEXT_EXCERPT_CODE_POINTS,
  type SessionTitleContextPage,
  type SessionTitleContextRequest,
} from '../ports/session-title-context'

interface TitleContextRow {
  request_index: number
  message_id: string
  role: string | null
  text: string | null
  text_length: number | null
}

const encoder = new TextEncoder()

const FIRST_TEXT_PART_EXPRESSION = [0, 1, 2, 3, 4, 5, 6, 7]
  .map((index) => `json_extract(m.message_json, '$.contentParts[${index}].text')`)
  .join(', ')

function clampExcerptLength(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value)) return TITLE_CONTEXT_EXCERPT_CODE_POINTS
  return Math.max(16, Math.min(2_048, value))
}

/**
 * Reads only the leading text needed by the title prompt. The SQL projection is
 * the storage-boundary guard: multi-MiB `message_json` values are never returned.
 */
export async function readSqlTitleContext(
  database: SessionRowSqlDatabase,
  request: SessionTitleContextRequest,
): Promise<SessionTitleContextPage | null> {
  const revisionRows = await database.query<{ commit_revision: number | null }>(
    'SELECT revision AS commit_revision FROM session_row_heads WHERE session_id = ? LIMIT 1',
    [request.sessionId],
  )
  const revision = revisionRows[0]?.commit_revision ?? null
  if (revision === null) return null
  if (request.expectedRevision !== undefined && request.expectedRevision !== revision) {
    throw new SessionRowConflictError(request.sessionId, request.expectedRevision, revision)
  }

  const messageIds = request.messageIds.slice(0, 4)
  if (messageIds.length === 0) {
    return { revision, excerpts: [], responseBytes: encoder.encode('[]').byteLength }
  }

  const excerptCodePoints = clampExcerptLength(request.excerptCodePoints)
  const requestedValues = messageIds.map((messageId, index) => `(?, ${index})`).join(', ')
  const sql = `
WITH requested(message_id, request_index) AS (VALUES ${requestedValues})
SELECT
  requested.request_index AS request_index,
  m.message_id AS message_id,
  COALESCE(
    json_extract(m.row_metadata_json, '$.facts.role'),
    json_extract(m.message_json, '$.role'),
    'user'
  ) AS role,
  substr(
    COALESCE(${FIRST_TEXT_PART_EXPRESSION}, ''),
    1,
    ?
  ) AS text,
  length(COALESCE(${FIRST_TEXT_PART_EXPRESSION}, '')) AS text_length
FROM requested
JOIN session_messages m
  ON m.session_id = ?
 AND m.message_id = requested.message_id
ORDER BY requested.request_index`
  const params: SessionRowSqlBindValue[] = [...messageIds, excerptCodePoints, request.sessionId]
  const rows = await database.query<TitleContextRow>(sql, params)
  const excerpts = rows.map((row) => {
    const text = typeof row.text === 'string' ? row.text : ''
    const originalTextLength = Number.isSafeInteger(row.text_length) ? Number(row.text_length) : text.length
    return {
      messageId: row.message_id,
      role: (row.role ?? 'user') as SessionTitleContextPage['excerpts'][number]['role'],
      text,
      originalTextLength,
      truncated: originalTextLength > excerptCodePoints || Array.from(text).length < originalTextLength,
    }
  })

  return {
    revision,
    excerpts,
    responseBytes: encoder.encode(JSON.stringify(rows)).byteLength,
  }
}
