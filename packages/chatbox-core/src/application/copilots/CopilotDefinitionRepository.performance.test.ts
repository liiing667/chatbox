import { performance } from 'node:perf_hooks'
import { describe, expect, test } from 'vitest'
import type { CopilotDetail } from '@shared/types'
import { CopilotDefinitionRepository, MY_COPILOTS_STORAGE_KEY } from './CopilotDefinitionRepository'

const ASSISTANT_COUNT = 1000
const INSTRUCTION_BYTES = 16 * 1024
const RENAMED_COUNT = 100
const MEDIAN_LIMIT_MS = 2000

const instruction = 'a'.repeat(INSTRUCTION_BYTES)

function makeAssistant(index: number): CopilotDetail {
  return {
    id: `cp-${String(index).padStart(4, '0')}`,
    name: `助手 ${index}`,
    prompt: `instruction-${index}-${instruction}`,
    description: `description-${index}`,
    tags: [`tag-${index % 11}`, `topic-${index % 7}`],
    createdAt: 1_700_000_000_000 + index,
    updatedAt: 1_700_000_001_000 + index,
    usedCount: index,
    sourceId: `source-${index}`,
    starred: index % 23 === 0,
  } as CopilotDetail
}

class JsonKeyValueStorage {
  private readonly values = new Map<string, string>()

  async get<T>(key: string): Promise<T | null> {
    const raw = this.values.get(key)
    return raw === undefined ? null : (JSON.parse(raw) as T)
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.values.set(key, JSON.stringify(value))
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }
}

function median(values: number[]): number {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0
}

describe('CopilotDefinitionRepository bulk rename performance', () => {
  test('renames 100 of 1000 16 KiB assistants and reloads a new instance within the limit', async () => {
    const totals: number[] = []

    for (let run = 0; run < 3; run += 1) {
      const storage = new JsonKeyValueStorage()
      const assistants = Array.from({ length: ASSISTANT_COUNT }, (_, index) => makeAssistant(index))
      await storage.set(MY_COPILOTS_STORAGE_KEY, assistants)

      // The legacy aggregate is migrated once before the measured concurrent edits.
      const writer = new CopilotDefinitionRepository(storage)
      await writer.read()

      const startedAt = performance.now()
      await Promise.all(
        Array.from({ length: RENAMED_COUNT }, (_, index) => {
          const original = assistants[index]
          return writer.upsert({ ...original, name: `新名称 ${index}` })
        })
      )
      const persistedAt = performance.now()

      const reader = new CopilotDefinitionRepository(storage)
      const loaded = await reader.read()
      const loadedAt = performance.now()
      totals.push(loadedAt - startedAt)

      expect(loaded).toHaveLength(ASSISTANT_COUNT)
      const byId = new Map(loaded.map((assistant) => [assistant.id, assistant]))

      for (let index = 0; index < RENAMED_COUNT; index += 1) {
        const id = `cp-${String(index).padStart(4, '0')}`
        const actual = byId.get(id)
        const expected = { ...assistants[index], name: `新名称 ${index}` }
        expect(actual).toEqual(expected)
      }

      for (let index = RENAMED_COUNT; index < ASSISTANT_COUNT; index += 1) {
        const id = `cp-${String(index).padStart(4, '0')}`
        expect(byId.get(id)).toEqual(assistants[index])
      }

      console.log(
        JSON.stringify({
          run,
          persistMs: Number((persistedAt - startedAt).toFixed(2)),
          newInstanceReadMs: Number((loadedAt - persistedAt).toFixed(2)),
          totalMs: Number((loadedAt - startedAt).toFixed(2)),
        })
      )
    }

    const medianTotalMs = median(totals)
    console.log(JSON.stringify({ medianTotalMs: Number(medianTotalMs.toFixed(2)), limitMs: MEDIAN_LIMIT_MS }))
    expect(medianTotalMs).toBeLessThanOrEqual(MEDIAN_LIMIT_MS)
  }, 30_000)
})
