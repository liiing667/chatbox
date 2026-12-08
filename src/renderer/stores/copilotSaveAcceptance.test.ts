import { beforeEach, describe, expect, test, vi } from 'vitest'
import { getCopilotMemorySelection, saveCopilotWithMemory } from './copilotStore'

const { persisted, setItemNow, getItemRaw, getItem, removeItem } = vi.hoisted(() => {
  const persisted = new Map<string, unknown>()
  return {
    persisted,
    setItemNow: vi.fn(async (key: string, value: unknown) => {
      persisted.set(key, value)
    }),
    getItemRaw: vi.fn(async (key: string) => (persisted.has(key) ? persisted.get(key) : null)),
    getItem: vi.fn(async (key: string, initialValue?: unknown) =>
      persisted.has(key) ? persisted.get(key) : initialValue
    ),
    removeItem: vi.fn(async (key: string) => {
      persisted.delete(key)
    }),
  }
})

vi.mock('@/storage', () => ({
  default: { getItem, getItemRaw, setItem: vi.fn(), setItemNow, removeItem },
  StorageKey: { MyCopilots: 'myCopilots' },
}))

const ownersKey = 'copilot-memory-owners'
const tokensKey = 'copilot-memory-state-tokens'

function oldCopilot() {
  return {
    id: 'cp1',
    name: 'Old Name',
    prompt: 'Old strategy',
    tags: ['keep-tag'],
    createdAt: 1000,
    updatedAt: 2000,
  }
}

describe('saveCopilotWithMemory', () => {
  beforeEach(() => {
    persisted.clear()
    setItemNow.mockReset().mockImplementation(async (key: string, value: unknown) => {
      persisted.set(key, value)
    })
    getItemRaw.mockReset().mockImplementation(async (key: string) => (persisted.has(key) ? persisted.get(key) : null))
    getItem.mockReset().mockImplementation(async (key: string, initialValue?: unknown) =>
      persisted.has(key) ? persisted.get(key) : initialValue
    )
    removeItem.mockReset().mockImplementation(async (key: string) => {
      persisted.delete(key)
    })

    persisted.set('myCopilots', [oldCopilot()])
    persisted.set(ownersKey, [{ id: 'cp1', name: 'Old Name' }])
    persisted.set(tokensKey, [{ id: 'cp1', token: 'old-token', retirementToken: 'old-token' }])
  })

  test('restores the previous instruction and memory scope after a failed combined save, then retries cleanly', async () => {
    let ownerWriteFailed = false
    setItemNow.mockImplementation(async (key: string, value: unknown) => {
      if (key === ownersKey && !ownerWriteFailed) {
        ownerWriteFailed = true
        throw new Error('memory owners write interrupted')
      }
      persisted.set(key, value)
    })

    const updated = { ...oldCopilot(), name: 'New Name', prompt: 'New strategy', updatedAt: 3000 }
    await expect(saveCopilotWithMemory(updated, false)).rejects.toThrow('memory owners write interrupted')

    expect(persisted.get('myCopilots')).toEqual([oldCopilot()])
    expect(persisted.get(ownersKey)).toEqual([{ id: 'cp1', name: 'Old Name' }])
    await expect(getCopilotMemorySelection('cp1')).resolves.toMatchObject({
      scope: { type: 'copilot', copilotId: 'cp1' },
    })

    setItemNow.mockImplementation(async (key: string, value: unknown) => {
      persisted.set(key, value)
    })
    await saveCopilotWithMemory(updated, false)

    expect(persisted.get('myCopilots')).toEqual([{ ...updated, updatedAt: expect.any(Number) }])
    expect(persisted.get(ownersKey)).toEqual([])
    await expect(getCopilotMemorySelection('cp1')).resolves.toMatchObject({ scope: { type: 'global' } })
  })
})
