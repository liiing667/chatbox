import type { CopilotDetail } from '@shared/types'
import type { KeyValueStoragePort } from '../../ports/key-value-storage'

export const MY_COPILOTS_STORAGE_KEY = 'myCopilots'
export const COPILOT_DEFINITION_INDEX_KEY = `${MY_COPILOTS_STORAGE_KEY}:index:v1`
export const COPILOT_DEFINITION_SHARD_PREFIX = `${MY_COPILOTS_STORAGE_KEY}:item:v1:`

/**
 * Small libraries keep using the historical aggregate key. Large libraries use
 * one key per assistant so renaming one 16 KiB instruction does not rewrite
 * the entire multi-MiB collection.
 */
const LEGACY_MIRROR_MAX_BYTES = 512 * 1024

interface CopilotDefinitionIndex {
  version: 1
  ids: string[]
}

type Layout = 'legacy' | 'sharded'

export function copilotDefinitionShardKey(id: string): string {
  return `${COPILOT_DEFINITION_SHARD_PREFIX}${encodeURIComponent(id)}`
}

function parseIndex(value: unknown): CopilotDefinitionIndex | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.ids)) return null
  if (!record.ids.every((id) => typeof id === 'string' && id.length > 0)) return null
  return { version: 1, ids: record.ids as string[] }
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

export interface CopilotDefinitionRepositoryOptions {
  storage: Pick<KeyValueStoragePort, 'get' | 'set'> &
    Partial<Pick<KeyValueStoragePort, 'remove' | 'keys'>>
  legacyMirrorMaxBytes?: number
}

/** Durable Copilot definitions with a compatible aggregate layout for small libraries. */
export class CopilotDefinitionRepository {
  private cache: CopilotDetail[] | undefined
  private readPromise: Promise<CopilotDetail[]> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private layout: Layout | undefined
  private collectionBytes = 0

  private readonly legacyMirrorMaxBytes: number

  constructor(private readonly storage: CopilotDefinitionRepositoryOptions['storage'], options: CopilotDefinitionRepositoryOptions = {}) {
    this.legacyMirrorMaxBytes = options.legacyMirrorMaxBytes ?? LEGACY_MIRROR_MAX_BYTES
  }

  peek(): CopilotDetail[] | undefined {
    return this.cache
  }

  async read(): Promise<CopilotDetail[]> {
    if (this.cache !== undefined) return this.cache
    if (!this.readPromise) {
      this.readPromise = this.load(false).finally(() => {
        this.readPromise = null
      })
    }
    return this.readPromise
  }

  async reload(): Promise<CopilotDetail[]> {
    this.cache = undefined
    this.readPromise = null
    this.layout = undefined
    return this.enqueue(() => this.load(true))
  }

  async upsert(record: CopilotDetail): Promise<CopilotDetail[]> {
    return this.enqueue(async () => {
      const current = await this.read()
      const index = current.findIndex((item) => item.id === record.id)
      const next = index === -1 ? [record, ...current] : current.map((item, i) => (i === index ? record : item))
      await this.commit(next, new Set([record.id]), new Set())
      return next
    })
  }

  async remove(id: string): Promise<CopilotDetail[]> {
    return this.enqueue(async () => {
      const current = await this.read()
      if (!current.some((item) => item.id === id)) return current
      const next = current.filter((item) => item.id !== id)
      await this.commit(next, new Set(), new Set([id]))
      return next
    })
  }

  async replaceAll(
    records: readonly CopilotDetail[],
    changedIds?: ReadonlySet<string>,
    deletedIdsOverride?: ReadonlySet<string>
  ): Promise<CopilotDetail[]> {
    return this.enqueue(async () => {
      const previous = this.cache ?? (await this.read())
      const next = [...records]
      const nextIds = new Set(next.map((record) => record.id))
      const changed =
        changedIds ??
        new Set(
          next
            .filter((record) => {
              const previousRecord = previous.find((item) => item.id === record.id)
              return !previousRecord || previousRecord !== record
            })
            .map((record) => record.id)
        )
      const deleted = deletedIdsOverride ?? new Set(previous.map((record) => record.id).filter((id) => !nextIds.has(id)))
      await this.commit(next, changed, deleted)
      return next
    })
  }

  /** Write the complete current projection to the historical aggregate key. */
  async syncLegacyProjection(): Promise<void> {
    const records = await this.read()
    await this.storage.set(MY_COPILOTS_STORAGE_KEY, records)
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(operation)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async load(forceReload: boolean): Promise<CopilotDetail[]> {
    const legacy = await this.storage.get<unknown>(MY_COPILOTS_STORAGE_KEY)
    if (Array.isArray(legacy)) {
      const records = legacy as CopilotDetail[]
      this.cache = records
      this.collectionBytes = byteLength(records)
      if (byteLength(records) <= this.legacyMirrorMaxBytes && !forceReload) {
        this.layout = 'legacy'
        return records
      }
      if (this.collectionBytes <= this.legacyMirrorMaxBytes) {
        this.layout = 'legacy'
        return records
      }
      await this.migrateToShards(records)
      this.layout = 'sharded'
      await this.removeKey(MY_COPILOTS_STORAGE_KEY)
      return records
    }

    const index = parseIndex(await this.storage.get<unknown>(COPILOT_DEFINITION_INDEX_KEY))
    if (!index) {
      this.cache = []
      this.layout = 'legacy'
      return []
    }

    const records = await Promise.all(
      index.ids.map(async (id) => {
        const record = await this.storage.get<CopilotDetail | null>(copilotDefinitionShardKey(id))
        return record && typeof record === 'object' && typeof record.id === 'string' ? record : null
      })
    )
    const byId = new Map(records.filter((record): record is CopilotDetail => record !== null).map((record) => [record.id, record]))
    const loaded = index.ids.map((id) => byId.get(id)).filter((record): record is CopilotDetail => record !== undefined)
    if (loaded.length !== index.ids.length) throw new Error('Invalid saved Copilots')
    this.cache = loaded
    this.layout = 'sharded'
    this.collectionBytes = loaded.reduce((total, record) => total + byteLength(record), 0)
    return loaded
  }

  private async migrateToShards(records: readonly CopilotDetail[]): Promise<void> {
    const concurrency = 8
    for (let offset = 0; offset < records.length; offset += concurrency) {
      await Promise.all(records.slice(offset, offset + concurrency).map((record) => this.storage.set(copilotDefinitionShardKey(record.id), record)))
    }
    await this.storage.set(COPILOT_DEFINITION_INDEX_KEY, { version: 1, ids: records.map((record) => record.id) } satisfies CopilotDefinitionIndex)
  }

  private async commit(next: CopilotDetail[], changedIds: ReadonlySet<string>, deletedIds: ReadonlySet<string>): Promise<void> {
    const useLegacyAggregate = this.layout !== 'sharded' && this.collectionBytes <= this.legacyMirrorMaxBytes

    if (useLegacyAggregate) {
      await this.storage.set(MY_COPILOTS_STORAGE_KEY, next)
      this.layout = 'legacy'
      this.collectionBytes = byteLength(next)
      this.cache = next
      return
    }

    const migrateAll = this.layout !== 'sharded'
    const shardWrites: Promise<void>[] = []
    if (migrateAll) {
      for (const record of next) shardWrites.push(this.storage.set(copilotDefinitionShardKey(record.id), record))
    } else {
      for (const record of next) {
        if (changedIds.has(record.id)) shardWrites.push(this.storage.set(copilotDefinitionShardKey(record.id), record))
      }
    }
    for (const id of deletedIds) shardWrites.push(this.removeKey(copilotDefinitionShardKey(id)))
    await Promise.all(shardWrites)

    await this.storage.set(COPILOT_DEFINITION_INDEX_KEY, { version: 1, ids: next.map((record) => record.id) } satisfies CopilotDefinitionIndex)
    this.layout = 'sharded'
    this.updateCollectionBytes(next, changedIds, deletedIds)
    this.cache = next
  }

  private updateCollectionBytes(
    next: CopilotDetail[],
    changedIds: ReadonlySet<string>,
    deletedIds: ReadonlySet<string>
  ): void {
    if (this.layout !== 'sharded' || this.cache === undefined) {
      this.collectionBytes = next.reduce((total, record) => total + byteLength(record), 0)
      return
    }
    const previousById = new Map(this.cache.map((record) => [record.id, record]))
    let bytes = this.collectionBytes
    for (const id of changedIds) {
      const previous = previousById.get(id)
      const current = next.find((record) => record.id === id)
      if (previous) bytes -= byteLength(previous)
      if (current) bytes += byteLength(current)
    }
    for (const id of deletedIds) {
      const previous = previousById.get(id)
      if (previous) bytes -= byteLength(previous)
    }
    this.collectionBytes = Math.max(0, bytes)
  }

  private async removeKey(key: string): Promise<void> {
    await this.storage.remove?.(key)
  }
}
