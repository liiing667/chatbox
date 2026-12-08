import { afterEach, describe, expect, it } from 'vitest'
import { projectRowFixture } from '../ports/testing/session-row-fixtures'
import { openNodeSessionRowDatabase, type NodeSessionRowSqlDatabase } from './node-sqlite.test-support'
import { SqlSessionRowStore } from './session-row-sql'

const databases: NodeSessionRowSqlDatabase[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

describe('SQL title context boundary', () => {
  it('returns only bounded excerpts while keeping all large message bodies stored', async () => {
    const database = openNodeSessionRowDatabase()
    databases.push(database)
    const store = new SqlSessionRowStore(database, undefined, { readByteBudget: 'none' })
    const sessionId = 'large-title-session'
    const threadId = 'active'
    const bodyLength = 200_000
    const ids = ['title-user-1', 'title-assistant-1', 'title-user-2', 'title-assistant-2']
    const messages = ids.map((messageId, index) => {
      const marker = `TITLE_MARKER_${index}_`
      return {
        id: messageId,
        role: index % 2 ? 'assistant' : 'user',
        timestamp: index + 1,
        contentParts: [{ type: 'text' as const, text: `${marker}${'x'.repeat(bodyLength - marker.length)}` }],
      }
    })
    const snapshot = projectRowFixture({
      revision: 1,
      record: { id: sessionId, name: 'Untitled', type: 'chat', storageFormat: 'rows', activeThreadId: threadId } as any,
      rows: {
        sessionId,
        threads: [
          {
            sessionId,
            threadId,
            threadOrder: -1,
            name: null,
            createdAt: 1,
            rootMessageId: ids[0],
            activeLeafMessageId: ids.at(-1),
            compactionPoints: [],
          },
        ],
        messages: messages.map((message, index) => ({
          sessionId,
          threadId,
          messageId: message.id,
          siblingOrder: index,
          parentMessageId: ids[index - 1] ?? null,
          activeChildId: ids[index + 1] ?? null,
          kind: 'message' as const,
          status: 'settled' as const,
          createdAt: message.timestamp,
          updatedAt: message.timestamp,
          branchId: null,
          message,
        })),
      },
    } as any)

    await store.writeRows(snapshot)
    const context = await store.readTitleContext({ sessionId, messageIds: ids, expectedRevision: 1 })

    expect(context).not.toBeNull()
    expect(context?.excerpts).toHaveLength(4)
    expect(context?.responseBytes).toBeLessThan(64 * 1024)
    expect(context?.excerpts.map((excerpt) => excerpt.messageId)).toEqual(ids)
    for (const [index, excerpt] of (context?.excerpts ?? []).entries()) {
      expect(excerpt.text.startsWith(`TITLE_MARKER_${index}_`)).toBe(true)
      expect(excerpt.text.length).toBeLessThanOrEqual(512)
      expect(excerpt.originalTextLength).toBe(bodyLength)
      expect(excerpt.truncated).toBe(true)
    }
    expect(database.executed.some((sql) => sql.includes('substr(') && sql.includes('contentParts'))).toBe(true)

    const full = await store.readMessages({ sessionId, messageIds: ids, expectedRevision: 1 })
    expect(full?.messages).toHaveLength(4)
    for (const [index, row] of (full?.messages ?? []).entries()) {
      const text = row.message.contentParts[0]?.type === 'text' ? row.message.contentParts[0].text : ''
      expect(text).toHaveLength(bodyLength)
      expect(text.startsWith(`TITLE_MARKER_${index}_`)).toBe(true)
    }
  })
})
