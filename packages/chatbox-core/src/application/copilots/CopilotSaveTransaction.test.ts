import { describe, expect, test, vi } from 'vitest'
import type { KeyValueStoragePort } from '../../ports'
import { COPILOT_MEMORY_OWNERS_STORAGE_KEY } from '../memory/MemoryPreferences'
import { MemoryService } from '../memory/MemoryService'
import { CopilotService, MY_COPILOTS_STORAGE_KEY } from './CopilotService'
import type { CopilotDetail } from '@shared/types'

class MemoryStorage implements KeyValueStoragePort {
  values = new Map<string, unknown>()

  get<T>(key: string): Promise<T | null> {
    return Promise.resolve((this.values.get(key) as T | undefined) ?? null)
  }

  set<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value))
    return Promise.resolve()
  }

  remove(key: string): Promise<void> {
    this.values.delete(key)
    return Promise.resolve()
  }

  keys(): Promise<string[]> {
    return Promise.resolve([...this.values.keys()])
  }
}

function copilot(overrides: Partial<CopilotDetail> = {}): CopilotDetail {
  return {
    id: 'cp1',
    name: 'Old Name',
    prompt: 'Old strategy',
    tags: ['keep-tag'],
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

describe('Copilot definition and memory save transaction', () => {
  test('rolls back the new instruction when turning memory off fails, then retries with the new scope', async () => {
    const storage = new MemoryStorage()
    const memory = new MemoryService({ storage })
    const service = new CopilotService({ storage, memoryLifecycle: memory, now: () => 3000 })
    const previous = copilot()
    storage.values.set(MY_COPILOTS_STORAGE_KEY, [previous])
    await service.hydrate()

    await service.upsert(previous, { memoryEnabled: true })
    const initialSelection = await memory.getCopilotMemorySelection('cp1')
    expect(initialSelection.scope).toMatchObject({ type: 'copilot', copilotId: 'cp1' })
    await memory.addMemoryForScope(initialSelection.scope, 'Original copilot fact')

    const originalSet = storage.set.bind(storage)
    let ownerWriteFailed = false
    const setSpy = vi.spyOn(storage, 'set').mockImplementation(async (key, value) => {
      if (key === COPILOT_MEMORY_OWNERS_STORAGE_KEY && !ownerWriteFailed) {
        ownerWriteFailed = true
        throw new Error('memory owners write interrupted')
      }
      return originalSet(key, value)
    })

    const updated = copilot({ name: 'New Name', prompt: 'New strategy' })
    await expect(service.upsert(updated, { memoryEnabled: false })).rejects.toThrow(
      'memory owners write interrupted'
    )

    const restoredPrevious = { ...previous, updatedAt: 3000 }
    expect(service.getSnapshot().copilots).toEqual([restoredPrevious])
    expect(await storage.get(MY_COPILOTS_STORAGE_KEY)).toEqual([restoredPrevious])

    const failedSelection = await memory.getCopilotMemorySelection('cp1')
    expect(failedSelection.scope).toMatchObject({ type: 'copilot', copilotId: 'cp1' })
    await expect(memory.listCopilotMemories('cp1')).resolves.toEqual([
      expect.objectContaining({ content: 'Original copilot fact' }),
    ])

    setSpy.mockRestore()
    await service.upsert(updated, { memoryEnabled: false })

    expect(service.getSnapshot().copilots.find((item) => item.id === 'cp1')).toMatchObject({
      name: 'New Name',
      prompt: 'New strategy',
      tags: ['keep-tag'],
      createdAt: 1000,
    })
    const recoveredSelection = await memory.getCopilotMemorySelection('cp1')
    expect(recoveredSelection.scope).toEqual({ type: 'global' })
    await expect(memory.listMemories()).resolves.toEqual([])
    await expect(memory.listCopilotMemories('cp1')).resolves.toHaveLength(1)
  })
})
