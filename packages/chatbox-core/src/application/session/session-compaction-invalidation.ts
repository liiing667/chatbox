import type { CompactionPoint, Message } from '../../types'
import type { SessionCommandPlan } from './session-command'
import type { StructureCommandReader } from './session-structure-plan'

export function contentPartsChanged(before: Message['contentParts'], after: Message['contentParts']): boolean {
  return JSON.stringify(before) !== JSON.stringify(after)
}

async function readAncestorIds(
  reader: StructureCommandReader,
  threadId: string,
  messageId: string,
): Promise<Set<string>> {
  const ids = new Set<string>()
  let anchor: string | null = messageId
  const seen = new Set<string>()
  while (anchor) {
    if (seen.has(anchor)) throw new Error('Compaction invalidation path contains a cycle')
    seen.add(anchor)
    const page = await reader.relations(threadId, { kind: 'ancestors', messageId: anchor }, 200)
    for (const row of page) ids.add(row.messageId)
    anchor = page.at(-1)?.parentMessageId ?? null
  }
  return ids
}

/**
 * A compaction point is a content contract over its root-to-boundary path.
 * Editing one of those original messages makes the stored summary stale. Remove
 * the affected checkpoint and collapse its summary pivot so the unchanged
 * original messages become the complete latest window again.
 */
export async function invalidateCompactionCoverageForEditedMessage(
  reader: StructureCommandReader,
  plan: SessionCommandPlan,
  editedMessageId: string,
): Promise<void> {
  const thread = reader.activeThread
  if (thread.compactionPoints.length === 0) return

  const editedPath = await readAncestorIds(reader, thread.threadId, editedMessageId)
  if (!editedPath.has(editedMessageId)) return

  const remainingPoints: CompactionPoint[] = []
  let changed = false
  for (const point of thread.compactionPoints) {
    const boundaryPath = await readAncestorIds(reader, thread.threadId, point.boundaryMessageId)
    if (!boundaryPath.has(editedMessageId)) {
      remainingPoints.push(point)
      continue
    }

    const metadataRows = await reader.metadata([point.boundaryMessageId, point.summaryMessageId])
    const metadataById = new Map(metadataRows.map((row) => [row.messageId, row]))
    const boundary = metadataById.get(point.boundaryMessageId)
    const summary = metadataById.get(point.summaryMessageId)
    if (!boundary || !summary) {
      // Torn checkpoints are repaired by the existing session repair path; do not
      // emit a pivot collapse against a missing summary.
      remainingPoints.push(point)
      continue
    }

    changed = true
    plan.diff.messages.delete.push(point.summaryMessageId)
    plan.diff.reparentChildren ??= []
    plan.diff.reparentChildren.push({
      threadId: thread.threadId,
      parentMessageId: point.summaryMessageId,
      newParentMessageId: point.boundaryMessageId,
      siblingOrderOffset: 0,
    })
    plan.diff.messageMetadataUpsert ??= []
    plan.diff.messageMetadataUpsert.push({
      ...boundary,
      activeChildId: summary.activeChildId ?? null,
    })
  }

  if (!changed) return
  const threadIndex = plan.diff.threads.upsert.findIndex((candidate) => candidate.threadId === thread.threadId)
  const nextThread = { ...thread, compactionPoints: remainingPoints }
  if (threadIndex >= 0) plan.diff.threads.upsert[threadIndex] = nextThread
  else plan.diff.threads.upsert.push(nextThread)
}
