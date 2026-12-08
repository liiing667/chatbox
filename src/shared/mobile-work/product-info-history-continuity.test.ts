import { InMemorySessionRepository } from '@chatbox/core/testing'
import { createDefaultSettings } from '@chatbox/core/domain/settings'
import { describe, expect, it } from 'vitest'
import { buildMobileProductInfoTool, type MobileProductInfoHost } from './product-info-tools'

type RunCli = (argv: string[]) => Promise<Record<string, any>>

async function createHarness(messages: Array<{ id: string; text: string; role?: 'user' | 'assistant' }>): Promise<{
  repository: InMemorySessionRepository
  run: RunCli
}> {
  const repository = new InMemorySessionRepository()
  await repository.seedSession({
    id: 'one',
    name: 'Example',
    type: 'chat',
    messages: messages.map(({ id, text, role = 'user' }) => ({
      id,
      timestamp: Number(id.replace(/\D/g, '')) || 1,
      role,
      contentParts: [{ type: 'text' as const, text }],
    })),
  } as any)
  const settings = { ...createDefaultSettings() }
  const host: MobileProductInfoHost = {
    getSettings: () => settings,
    refreshAccount: async () => true,
    getVersion: async () => ({ installedVersion: '1.0', platform: 'node' }),
    listChats: async () => ({
      items: [{ id: 'one', name: 'Example', createdAt: 0, sortOrder: 0 }],
      total: 1,
      nextCursor: null,
    }),
    readChatPage: async (request) => repository.readSessionTranscriptWindow(request),
  }
  const cli = buildMobileProductInfoTool(host, new AbortController().signal)
  return {
    repository,
    run: (argv) =>
      cli.execute?.({ argv }, { toolCallId: 'test', messages: [], context: {} }) as Promise<Record<string, any>>,
  }
}

async function collectSearch(run: RunCli, cursor: string | undefined, limit = 1): Promise<string[]> {
  const ids: string[] = []
  let current = cursor
  for (let pages = 0; pages < 300; pages++) {
    const argv = current
      ? ['chats', 'search', 'needle', '--limit', String(limit), '--cursor', current]
      : ['chats', 'search', 'needle', '--limit', String(limit)]
    const output = await run(argv)
    expect(output.error).toBeUndefined()
    ids.push(...output.hits.map((hit: { messageId: string }) => hit.messageId))
    current = output.nextCursor ?? undefined
    if (!current) break
  }
  return ids
}

function decodeCursor(cursor: string): Record<string, any> {
  return JSON.parse(decodeURIComponent(cursor))
}

function encodeCursor(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value))
}

describe('mobile chat history search continuity', () => {
  it('pages a long forward history without combining a cursor with head origin', async () => {
    const messages = Array.from({ length: 120 }, (_, index) => ({
      id: `m${index}`,
      text: `needle ${index} ${'x'.repeat(100)}`,
    }))
    const { run } = await createHarness(messages)
    const first = await run(['chats', 'search', 'needle', '--limit', '1'])
    expect(first.error).toBeUndefined()
    const rest = await collectSearch(run, first.nextCursor, 1)
    const ids = [first.hits[0].messageId, ...rest]
    expect(ids).toEqual(Array.from({ length: 120 }, (_, index) => `m${index}`))
  })

  it('continues after renaming a session across a 50-message page boundary', async () => {
    const messages = Array.from({ length: 120 }, (_, index) => ({
      id: `m${index}`,
      text: `${index < 50 ? 'ordinary' : 'needle'} ${index} ${'x'.repeat(100)}`,
    }))
    const { repository, run } = await createHarness(messages)
    const first = await run(['chats', 'search', 'needle', '--limit', '20'])
    expect(first.error).toBeUndefined()
    expect(first.hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(
      Array.from({ length: 20 }, (_, index) => `m${50 + index}`)
    )

    await repository.executeSessionCommand('one', {
      type: 'header',
      updater: { name: 'Renamed conversation' },
    } as any)

    const rest = await collectSearch(run, first.nextCursor, 20)
    expect([...first.hits.map((hit: { messageId: string }) => hit.messageId), ...rest]).toEqual(
      Array.from({ length: 70 }, (_, index) => `m${50 + index}`)
    )
  })

  it('recovers when the page-boundary anchor is deleted and keeps the remaining order', async () => {
    const messages = Array.from({ length: 120 }, (_, index) => ({
      id: `m${index}`,
      text: `${index < 50 ? 'ordinary' : 'needle'} ${index} ${'x'.repeat(100)}`,
    }))
    const { repository, run } = await createHarness(messages)
    const first = await run(['chats', 'search', 'needle', '--limit', '20'])
    expect(first.error).toBeUndefined()

    await repository.executeSessionCommand('one', {
      type: 'structure',
      operation: { action: 'message-remove', messageId: 'm49', replacementPivotId: 'replacement' },
    } as any)

    const rest = await collectSearch(run, first.nextCursor, 20)
    expect([...first.hits.map((hit: { messageId: string }) => hit.messageId), ...rest]).toEqual(
      Array.from({ length: 70 }, (_, index) => `m${50 + index}`)
    )
  })

  it('skips an edited message and preserves the surrounding forward order', async () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, text: `needle ${index}` }))
    const { repository, run } = await createHarness(messages)
    const first = await run(['chats', 'search', 'needle', '--limit', '5'])
    expect(first.hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])

    await repository.executeSessionCommand('one', {
      type: 'update',
      messageId: 'm10',
      updater: { contentParts: [{ type: 'text', text: 'edited away from the query' }] },
    } as any)

    const rest = await collectSearch(run, first.nextCursor, 5)
    expect([...first.hits.map((hit: { messageId: string }) => hit.messageId), ...rest]).toEqual([
      'm0',
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
      'm6',
      'm7',
      'm8',
      'm9',
      'm11',
    ])
  })

  it('rejects cursors whose query, archive, or session scope changed', async () => {
    const { run } = await createHarness([
      { id: 'm0', text: 'needle one' },
      { id: 'm1', text: 'needle two' },
    ])
    const first = await run(['chats', 'search', 'needle', '--limit', '1'])
    expect(first.nextCursor).toBeTruthy()
    const cursor = decodeCursor(first.nextCursor)

    const changedQuery = encodeCursor({ ...cursor, query: 'different' })
    const queryOutput = await run(['chats', 'search', 'needle', '--cursor', changedQuery])
    expect(queryOutput.error).toBeTruthy()

    const changedArchive = encodeCursor({ ...cursor, archived: true })
    const archiveOutput = await run(['chats', 'search', 'needle', '--cursor', changedArchive])
    expect(archiveOutput.error).toBeTruthy()

    const changedSession = encodeCursor({ ...cursor, sessionId: 'other-session' })
    const sessionOutput = await run(['chats', 'search', 'needle', '--cursor', changedSession])
    expect(sessionOutput.error).toBeTruthy()
  })

  it('matches NFC and NFD text in the mobile history search', async () => {
    const { run } = await createHarness([
      { id: 'nfd', text: 'NFD cafe\u0301' },
      { id: 'nfc', text: 'NFC caf\u00e9' },
    ])
    const output = await run(['chats', 'search', 'caf\u00e9', '--limit', '10'])
    expect(output.error).toBeUndefined()
    expect(output.hits.map((hit: { messageId: string }) => hit.messageId)).toEqual(['nfd', 'nfc'])
  })

  it('paginates compact history backward across long conversations and survives rename', async () => {
    const messages = Array.from({ length: 120 }, (_, index) => ({ id: `m${index}`, text: `history ${index}` }))
    const { repository, run } = await createHarness(messages)
    const first = await run(['chats', 'read', 'one', '--limit', '20'])
    expect(first.error).toBeUndefined()
    const chunks: string[][] = [first.messages.map((message: { messageId: string }) => message.messageId)]
    expect(chunks[0]).toEqual(Array.from({ length: 20 }, (_, index) => `m${100 + index}`))

    await repository.executeSessionCommand('one', {
      type: 'header',
      updater: { name: 'Renamed history' },
    } as any)

    let cursor = first.nextCursor as string | null
    for (let pages = 0; cursor && pages < 20; pages++) {
      const output = await run(['chats', 'read', 'one', '--limit', '20', '--cursor', cursor])
      expect(output.error).toBeUndefined()
      chunks.push(output.messages.map((message: { messageId: string }) => message.messageId))
      cursor = output.nextCursor ?? null
    }

    expect(chunks).toEqual([
      Array.from({ length: 20 }, (_, index) => `m${100 + index}`),
      Array.from({ length: 20 }, (_, index) => `m${80 + index}`),
      Array.from({ length: 20 }, (_, index) => `m${60 + index}`),
      Array.from({ length: 20 }, (_, index) => `m${40 + index}`),
      Array.from({ length: 20 }, (_, index) => `m${20 + index}`),
      Array.from({ length: 20 }, (_, index) => `m${index}`),
    ])
  })
})
