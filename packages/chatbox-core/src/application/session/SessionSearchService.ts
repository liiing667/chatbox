import { findLiteralSearchLocation } from '@shared/services/native-session-search'
import { getMessageText } from '@shared/utils/message'
import type { SessionSearchRepositoryPort, SessionSearchWindowRequest } from '../../ports/session-search-source'
import { SessionRowConflictError } from '../../ports/session-row-store'
import type { SessionTranscriptPage } from '../../ports/session-transcript-source'
import { isActionAvailableInMode, resolveSessionMode } from '../../session/mode-policy'
import type { Message, SessionHeader, SessionMetaPage } from '../../types'

export interface SessionSearchPort extends SessionSearchRepositoryPort {
  listSessionsMetaPage(cursor: number, limit?: number): Promise<SessionMetaPage>
}

export interface SessionSearchHit {
  sessionId: string
  sessionName: string
  messageId?: string
  preview: string
}

export interface SessionSearchResult {
  hits: SessionSearchHit[]
  limitReached: boolean
  failedSessionIds: string[]
}

export interface SessionSearchOptions {
  sessionId?: string
  hideSystemPromptMessage?: boolean | ((header: SessionHeader) => boolean)
  conversationOnly?: boolean
  matchAllTerms?: boolean
  includeSessionTitle?: boolean
  excludeMessageId?: string
  limit?: number
  signal?: AbortSignal
  onProgress?(result: SessionSearchResult): void
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('Search canceled')
}

function previewAt(text: string, index: number): string {
  const start = Math.max(0, index - 80)
  const end = Math.min(text.length, start + 320)
  return `${start ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`
}

/**
 * Searches current selected paths in bounded batches, newest first. Each batch
 * releases the command queue; candidates are rechecked before publication.
 */
export class SessionSearchService {
  constructor(
    private readonly sessions: SessionSearchPort,
    private readonly yieldControl: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 0))
  ) {}

  async search(query: string, options: SessionSearchOptions = {}): Promise<SessionSearchResult> {
    const normalizedQuery = query.trim()
    const limit = options.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid search result limit')
    if (normalizedQuery.length > 2000) throw new RangeError('Search query is too long')
    const hits: SessionSearchHit[] = []
    const failedSessionIds = new Set<string>()
    const snapshot = (pending: readonly SessionSearchHit[] = []): SessionSearchResult => ({
      hits: [...hits, ...pending],
      limitReached: hits.length + pending.length >= limit,
      failedSessionIds: [...failedSessionIds],
    })
    checkAborted(options.signal)
    if (!normalizedQuery) return snapshot()
    const locateMatch = (value: string) =>
      findLiteralSearchLocation(value, normalizedQuery, Boolean(options.matchAllTerms))
    options.onProgress?.(snapshot())

    const searchSession = async (sessionId: string): Promise<void> => {
      const sessionLimit = Math.max(0, limit - hits.length)
      if (sessionLimit === 0) return
      for (let attempt = 0; attempt < 2; attempt++) {
        const accepted: SessionSearchHit[] = []
        const provisional: SessionSearchHit[] = []
        const scan: {
          request: SessionSearchWindowRequest
          page: SessionTranscriptPage | null
          header: SessionHeader | null
          index: number
          previousCursorKey: string | undefined
          exhausted: boolean
        } = {
          request: { sessionId, signal: options.signal },
          page: null,
          header: null,
          index: -1,
          previousCursorKey: undefined,
          exhausted: false,
        }
        const publish = () => options.onProgress?.(snapshot([...accepted, ...provisional]))
        try {
          checkAborted(options.signal)
          const initial = await this.sessions.readSessionSearchCandidates({
            sessionId,
            messageIds: [],
            signal: options.signal,
          })
          checkAborted(options.signal)
          if (!initial) return
          const visible = (role: Message['role'], hasBackgroundTask: boolean, header: SessionHeader) => {
            const hidesPrompt =
              (typeof options.hideSystemPromptMessage === 'function'
                ? options.hideSystemPromptMessage(header)
                : Boolean(options.hideSystemPromptMessage)) ||
              !isActionAvailableInMode('session-system-prompt', resolveSessionMode(header.settings?.agentMode?.value))
            return (
              !(hidesPrompt && role === 'system') &&
              !(options.conversationOnly && (hasBackgroundTask || (role !== 'user' && role !== 'assistant')))
            )
          }
          const matchMessage = (message: Message, header: SessionHeader): SessionSearchHit | undefined => {
            checkAborted(options.signal)
            if (message.id === options.excludeMessageId) return
            if (!visible(message.role, Boolean(message.backgroundTask), header)) return
            const text = getMessageText(message)
            const location = locateMatch(text)
            if (location)
              return {
                sessionId,
                sessionName: header.name,
                messageId: message.id,
                preview: previewAt(location.text, location.index),
              }
          }
          const titleLocation =
            options.includeSessionTitle === false ? undefined : locateMatch(initial.current.header.name)
          if (titleLocation)
            provisional.push({
              sessionId,
              sessionName: initial.current.header.name,
              preview: previewAt(titleLocation.text, titleLocation.index),
            })

          // Scan newest-to-oldest while retaining the exact page position. A
          // provisional quota may contain candidates that fail final recheck;
          // later rounds resume at the next older row instead of returning an
          // underfilled page or skipping the remainder of the current page.
          const collectProvisional = async (): Promise<void> => {
            while (!scan.exhausted && accepted.length + provisional.length < sessionLimit) {
              checkAborted(options.signal)
              if (!scan.page) {
                const batch = await this.sessions.readSessionSearchWindow(scan.request)
                checkAborted(options.signal)
                if (!batch?.page) throw new Error('Conversation disappeared while searching')
                scan.page = batch.page
                scan.header = batch.current.header
                scan.index = scan.page.messages.length - 1
              }
              const page = scan.page
              const header = scan.header as SessionHeader
              while (scan.index >= 0 && accepted.length + provisional.length < sessionLimit) {
                const row = page.messages[scan.index--]
                const hit = matchMessage(row.message, header)
                if (
                  hit &&
                  !provisional.some((candidate) => candidate.messageId && candidate.messageId === hit.messageId)
                )
                  provisional.push(hit)
              }
              if (scan.index >= 0) break

              publish()
              await this.yieldControl()
              checkAborted(options.signal)

              if (!page.older) {
                scan.exhausted = true
                break
              }
              const { threadId, threadOrder, messageId, direction } = page.older
              const cursorKey = JSON.stringify([threadId, threadOrder, messageId, direction])
              if (cursorKey === scan.previousCursorKey) {
                throw new Error('Message search cursor did not advance')
              }
              scan.previousCursorKey = cursorKey
              scan.request = { sessionId, cursor: page.older, signal: options.signal }
              scan.page = null
              scan.header = null
              await this.yieldControl()
              checkAborted(options.signal)
            }
          }

          // Recheck bodies one at a time so even a page of oversized matches cannot
          // retain an unbounded body batch or hold the command queue for the scan.
          const validateProvisional = async (candidates: readonly SessionSearchHit[]): Promise<SessionSearchHit[]> => {
            const checked: Array<{
              hit: SessionSearchHit
              role: Message['role']
              hasBackgroundTask: boolean
            }> = []
            for (const candidate of candidates) {
              if (!candidate.messageId) continue
              checkAborted(options.signal)
              const batch = await this.sessions.readSessionSearchWindow({
                sessionId,
                messageId: candidate.messageId,
                signal: options.signal,
              })
              checkAborted(options.signal)
              const message = batch?.page?.messages.find((row) => row.messageId === candidate.messageId)?.message
              if (message && batch) {
                const hit = matchMessage(message, batch.current.header)
                if (hit) checked.push({ hit, role: message.role, hasBackgroundTask: Boolean(message.backgroundTask) })
              }
              await this.yieldControl()
              checkAborted(options.signal)
            }
            const final = await this.sessions.readSessionSearchCandidates({
              sessionId,
              messageIds: checked.map(({ hit }) => hit.messageId!),
              signal: options.signal,
            })
            checkAborted(options.signal)
            if (!final) throw new Error('Conversation disappeared while searching')

            const confirmed: SessionSearchHit[] = []
            if (candidates.some((candidate) => candidate.messageId === undefined)) {
              const title = locateMatch(final.current.header.name)
              if (title)
                confirmed.push({
                  sessionId,
                  sessionName: final.current.header.name,
                  preview: previewAt(title.text, title.index),
                })
            }
            const selected = new Set(final.selectedMessageIds)
            for (const candidate of checked) {
              if (
                selected.has(candidate.hit.messageId!) &&
                visible(candidate.role, candidate.hasBackgroundTask, final.current.header)
              )
                confirmed.push({ ...candidate.hit, sessionName: final.current.header.name })
            }
            return confirmed
          }

          while (accepted.length < sessionLimit) {
            await collectProvisional()
            if (provisional.length === 0) break
            const confirmed = await validateProvisional(provisional)
            provisional.length = 0
            accepted.push(...confirmed)
            publish()
          }
          hits.push(...accepted.slice(0, sessionLimit))
          options.onProgress?.(snapshot())
          return
        } catch (error) {
          checkAborted(options.signal)
          // A changed selected anchor or an external writer may invalidate a
          // batch. Retry once, discarding this session's provisional results.
          publish()
          if (error instanceof SessionRowConflictError && attempt === 0) continue
          failedSessionIds.add(sessionId)
          options.onProgress?.(snapshot())
          return
        }
      }
    }

    if (options.sessionId) {
      await searchSession(options.sessionId)
      return snapshot()
    }

    const seenSessions = new Set<string>()
    const seenCursors = new Set<number>()
    let cursor: number | null = 0
    while (cursor !== null && hits.length < limit) {
      checkAborted(options.signal)
      if (seenCursors.has(cursor)) throw new Error('Conversation search cursor did not advance')
      seenCursors.add(cursor)
      const page: SessionMetaPage = await this.sessions.listSessionsMetaPage(cursor, 30)
      checkAborted(options.signal)
      for (const meta of page.items) {
        if (seenSessions.has(meta.id)) continue
        seenSessions.add(meta.id)
        await searchSession(meta.id)
        if (hits.length >= limit) break
      }
      cursor = page.nextCursor
      await this.yieldControl()
    }
    checkAborted(options.signal)
    return snapshot()
  }
}
