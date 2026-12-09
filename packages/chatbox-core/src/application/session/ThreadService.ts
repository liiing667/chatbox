import { v5 as uuidv5 } from 'uuid'
import type { SessionHeader, SessionThread } from '../../types'
import type { SessionStructureResult, SessionThreadOperation } from '../../ports/session-structure-command'
import type { SessionUseCasePort } from './session-use-case-port'

/** Identity of the visible conversation, independent of the reusable session ID. */
export interface CurrentThreadTarget {
  sessionId: string
  firstMessageId: string | undefined
  lastArchivedThreadId: string | undefined
}

export interface ThreadServiceDependencies {
  sessions: Pick<
    SessionUseCasePort,
    'getCurrentThreadIdentity' | 'executeStructureCommand' | 'getSessionHeader' | 'readSessionThread'
  >
  createId(): string
  now(): number
  getDefaultSystemPrompt(): string
  getLiveMessageIds?(sessionId: string): ReadonlySet<string>
  subscribeGenerationRuntime?(listener: () => void): () => void
  cancelMessageIds?(sessionId: string, messageIds: string[]): void
  copyThread(source: {
    sessionId: string
    threadId: string
    expectedRevision: number
    targetSessionId: string
  }): Promise<SessionHeader>
  deleteSession?(sessionId: string): Promise<void>
  restoreThread?(request: {
    fromSessionId: string
    toSessionId: string
    threadId: string
  }): Promise<{ threadId: string }>
}

/** Stable target identity makes an interrupted or retried move idempotent. */
export function movedThreadTargetId(sessionId: string, threadId: string): string {
  return uuidv5(`${sessionId}\u0000move-thread\u0000${threadId}`, uuidv5.URL)
}

/**
 * Host-neutral orchestration for thread/history use cases. UI effects such as
 * scrolling, focusing and route changes are intentionally returned to the
 * caller instead of being performed here.
 */
export class ThreadService {
  private readonly moveTails = new Map<string, Promise<unknown>>()

  constructor(private readonly dependencies: ThreadServiceDependencies) {}

  private cancellationIds(
    sessionId: string,
    result: SessionStructureResult,
    everLiveIds: ReadonlySet<string>
  ): Set<string> {
    const liveIds = this.dependencies.getLiveMessageIds?.(sessionId)
    const ids = new Set(result.cancelMessageIds.filter((id) => !everLiveIds.has(id) || liveIds?.has(id)))
    for (const id of result.affectedMessageIds ?? []) if (liveIds?.has(id)) ids.add(id)
    return ids
  }

  private cancelCommitted(sessionId: string, result: SessionStructureResult, everLiveIds: ReadonlySet<string>): void {
    const ids = this.cancellationIds(sessionId, result, everLiveIds)
    if (ids.size) this.dependencies.cancelMessageIds?.(sessionId, [...ids])
  }

  private async execute(sessionId: string, operation: SessionThreadOperation): Promise<SessionStructureResult> {
    const liveAtStart = new Set(this.dependencies.getLiveMessageIds?.(sessionId) ?? [])
    const everLiveIds = new Set(liveAtStart)
    const unsubscribe = this.dependencies.subscribeGenerationRuntime?.(() => {
      for (const id of this.dependencies.getLiveMessageIds?.(sessionId) ?? []) everLiveIds.add(id)
    })
    try {
      const committed = await this.dependencies.sessions.executeStructureCommand(
        sessionId,
        {
          ...operation,
          activeGenerationMessageIds: [...liveAtStart],
        },
        (result) => this.cancelCommitted(sessionId, result, everLiveIds)
      )
      if (!committed) throw new Error('Structure command did not return a result')
      return committed
    } finally {
      unsubscribe?.()
    }
  }

  private identity(sessionId: string): Promise<CurrentThreadTarget | null> {
    return this.dependencies.sessions.getCurrentThreadIdentity(sessionId)
  }

  async edit(sessionId: string, threadId: string, update: Pick<Partial<SessionThread>, 'name'>): Promise<boolean> {
    if (!(await this.identity(sessionId))) return false
    return (await this.execute(sessionId, { action: 'thread-rename', threadId, name: update.name })).applied
  }

  async remove(sessionId: string, threadId: string, expectedCurrent?: CurrentThreadTarget): Promise<boolean> {
    const current = await this.identity(sessionId)
    if (!current) return false
    return (
      await this.execute(sessionId, {
        action: 'thread-delete',
        threadId,
        expectedCurrent,
      })
    ).applied
  }

  async switch(sessionId: string, threadId: string): Promise<boolean> {
    if (!(await this.identity(sessionId))) return false
    return (
      await this.execute(sessionId, {
        action: 'thread-switch',
        threadId,
        archiveId: this.dependencies.createId(),
        now: this.dependencies.now(),
      })
    ).applied
  }

  async refreshContextAndCreateNew(sessionId: string): Promise<boolean> {
    return (await this.createWithRollback(sessionId)) !== null
  }

  async createWithRollback(sessionId: string): Promise<CurrentThreadTarget | null> {
    if (!(await this.identity(sessionId))) return null
    const archiveId = this.dependencies.createId()
    const result = await this.execute(sessionId, {
      action: 'thread-create',
      archiveId,
      now: this.dependencies.now(),
      systemMessageId: this.dependencies.createId(),
      defaultSystemPrompt: this.dependencies.getDefaultSystemPrompt(),
    })
    return result.currentThreadTarget ?? null
  }

  async removeCurrent(sessionId: string, expectedCurrent?: CurrentThreadTarget): Promise<boolean> {
    const source = await this.dependencies.sessions.getSessionHeader(sessionId)
    const identity = expectedCurrent ?? (await this.identity(sessionId))
    if (!source || !identity) return false
    return this.remove(sessionId, source.activeThreadId, identity)
  }

  async rollbackCreated(target: CurrentThreadTarget): Promise<boolean> {
    const source = await this.dependencies.sessions.getSessionHeader(target.sessionId)
    if (!source) return false
    return (
      await this.execute(target.sessionId, {
        action: 'thread-delete',
        threadId: source.activeThreadId,
        expectedCurrent: target,
        onlyEmpty: true,
      })
    ).applied
  }

  async compressAndCreate(sessionId: string, summary: string): Promise<boolean> {
    if (!(await this.identity(sessionId))) return false
    const archiveId = this.dependencies.createId()
    return (
      await this.execute(sessionId, {
        action: 'thread-create',
        archiveId,
        now: this.dependencies.now(),
        systemMessageId: this.dependencies.createId(),
        defaultSystemPrompt: this.dependencies.getDefaultSystemPrompt(),
        summary: { messageId: this.dependencies.createId(), text: summary },
      })
    ).applied
  }

  /**
   * Moves selected archived threads into their own conversations.
   *
   * The operation is all-or-nothing: every selected thread gets exactly one
   * published target, and only then are the source threads removed in one
   * revision-fenced command. Any copy or source-deletion failure removes the
   * targets again so the source history is retained instead of leaving a
   * half-moved duplicate behind.
   *
   * Target ids are derived from the source session and thread identities, so a
   * retry after a crash or a re-opened app reuses the published copies instead
   * of creating another set.
   */
  moveManyToConversations(sessionId: string, threadIds: string[]): Promise<string[] | null> {
    const key = `${sessionId}\u0000${[...new Set(threadIds)].sort().join('\u0000')}`
    const previous = this.moveTails.get(key) ?? Promise.resolve()
    const run = previous.then(() => this.moveManyUnlocked(sessionId, threadIds))
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.moveTails.set(key, tail)
    void tail.then(() => {
      if (this.moveTails.get(key) === tail) this.moveTails.delete(key)
    })
    return run
  }

  private async moveManyUnlocked(sessionId: string, threadIds: string[]): Promise<string[] | null> {
    const source = await this.dependencies.sessions.getSessionHeader(sessionId)
    if (!source) return null
    const ids = [...new Set(threadIds)]
    if (!ids.length) return []
    const targets = ids.map((threadId) => movedThreadTargetId(sessionId, threadId))
    const resolvedTargets = [...targets]
    const present: Array<{ threadId: string; targetSessionId: string }> = []
    for (let index = 0; index < ids.length; index += 1) {
      const thread = await this.dependencies.sessions.readSessionThread({
        sessionId,
        threadId: ids[index],
        expectedRevision: source.revision,
      })
      if (thread) {
        present.push({ threadId: ids[index], targetSessionId: targets[index] })
        continue
      }
      // A thread that is already gone may only be treated as moved when its
      // deterministic target exists; otherwise this is a foreign/stale request.
      const target = await this.dependencies.sessions.getSessionHeader(targets[index])
      if (!target) throw new Error(`Thread ${ids[index]} is missing and has no published target`)
    }
    const created: string[] = []
    const cleanup = async () => {
      // Never remove a target whose source thread is already gone: that target
      // may be the only surviving copy from an earlier interrupted attempt.
      for (const targetId of [...new Set(created)]) {
        try {
          await this.dependencies.deleteSession?.(targetId)
        } catch (error) {
          console.warn('Failed to roll back a moved conversation target:', error)
        }
      }
    }
    try {
      for (const item of present) {
        const existing = await this.dependencies.sessions.getSessionHeader(item.targetSessionId)
        if (existing) {
          // A target from an interrupted attempt may predate source edits.
          // Rebuild it from the current source revision instead of completing
          // the move with stale content.
          await this.dependencies.deleteSession?.(item.targetSessionId)
        }
        const copied = await this.dependencies.copyThread({
          sessionId,
          threadId: item.threadId,
          expectedRevision: source.revision,
          targetSessionId: item.targetSessionId,
        })
        created.push(copied.id)
        resolvedTargets[ids.indexOf(item.threadId)] = copied.id
      }
      if (present.length) {
        await this.execute(sessionId, {
          action: 'thread-delete-many',
          threadIds: present.map((item) => item.threadId),
          expectedRevision: source.revision,
        })
      }
      return resolvedTargets
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  moveToConversation(sessionId: string, threadId: string): Promise<string | null> {
    const key = `${sessionId}\u0000${threadId}`
    const previous = this.moveTails.get(key) ?? Promise.resolve()
    const run = previous.then(() => this.moveOneUnlocked(sessionId, threadId))
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.moveTails.set(key, tail)
    void tail.then(() => {
      if (this.moveTails.get(key) === tail) this.moveTails.delete(key)
    })
    return run
  }

  private async moveOneUnlocked(sessionId: string, threadId: string): Promise<string | null> {
    const source = await this.dependencies.sessions.getSessionHeader(sessionId)
    if (source?.activeThreadId === threadId) {
      const targetSessionId = movedThreadTargetId(sessionId, threadId)
      const existing = await this.dependencies.sessions.getSessionHeader(targetSessionId)
      const thread = await this.dependencies.sessions.readSessionThread({
        sessionId,
        threadId,
        expectedRevision: source.revision,
      })
      if (!thread) return existing ? targetSessionId : null
      if (existing) await this.dependencies.deleteSession?.(targetSessionId)
      const copied = await this.dependencies.copyThread({
        sessionId,
        threadId,
        expectedRevision: source.revision,
        targetSessionId,
      })
      try {
        await this.execute(sessionId, {
          action: 'thread-delete',
          threadId,
          expectedRevision: source.revision,
          expectedCurrent: await this.dependencies.sessions.getCurrentThreadIdentity(sessionId),
        })
      } catch (error) {
        try {
          await this.dependencies.deleteSession?.(copied.id)
        } catch (cleanupError) {
          console.warn('Failed to roll back the moved conversation', cleanupError)
        }
        throw error
      }
      return copied.id
    }
    const targets = await this.moveManyToConversations(sessionId, [threadId])
    return targets?.[0] ?? null
  }

  /**
   * Reverses a published move. Restoring reads the target at undo time, so
   * edits confirmed after the move travel back with the thread. The source
   * session itself is read at undo time under its current revision, so undo
   * never replaces newer edits there with the pre-move snapshot.
   */
  async undoMoveToConversations(sessionId: string, targetSessionIds: string[]): Promise<string[]> {
    const restored: string[] = []
    for (const targetSessionId of [...new Set(targetSessionIds)]) {
      const target = await this.dependencies.sessions.getSessionHeader(targetSessionId)
      if (!target) continue
      if (!this.dependencies.restoreThread) throw new Error('Thread restore is unavailable')
      const result = await this.dependencies.restoreThread({
        fromSessionId: targetSessionId,
        toSessionId: sessionId,
        threadId: target.activeThreadId,
      })
      restored.push(result.threadId)
    }
    for (const targetSessionId of [...new Set(targetSessionIds)]) {
      try {
        await this.dependencies.deleteSession?.(targetSessionId)
      } catch (error) {
        console.warn('Failed to remove an undone move target:', error)
      }
    }
    return restored
  }

  async moveCurrentToConversation(sessionId: string): Promise<string | null> {
    const source = await this.dependencies.sessions.getSessionHeader(sessionId)
    return source ? this.moveToConversation(sessionId, source.activeThreadId) : null
  }
}
