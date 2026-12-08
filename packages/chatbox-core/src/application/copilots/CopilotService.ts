import type { CopilotDetail, ImageSource } from '@shared/types'
import type { KeyValueStoragePort } from '../../ports'

import { CopilotDefinitionRepository } from './CopilotDefinitionRepository'

export { MY_COPILOTS_STORAGE_KEY } from './CopilotDefinitionRepository'

export interface CopilotSnapshot {
  copilots: readonly CopilotDetail[]
  isLoading: boolean
  error: Error | null
}

export interface CopilotStorageScope {
  /** Refresh while retaining the storage lock. */
  reload(): Promise<void>
}

export interface CopilotMemoryLifecycle {
  /** Holds the memory lock and restores memory if the definition write fails. */
  retireCopilot(id: string, commitRemoval: () => Promise<void>): Promise<void>
  setCopilotMemoryEnabled(owner: { id: string; name: string }, enabled: boolean): Promise<void>
}
export interface CopilotSaveOptions {
  memoryEnabled?: boolean
}
export interface CopilotServiceOptions {
  memoryLifecycle?: CopilotMemoryLifecycle
  storage: Pick<KeyValueStoragePort, 'get' | 'set'> & Partial<Pick<KeyValueStoragePort, 'remove' | 'keys'>>
  now?: () => number
}

export function isCopilotDetail(value: unknown): value is CopilotDetail {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.prompt === 'string' &&
    ['picUrl', 'description', 'sourceId'].every((key) => value[key] === undefined || typeof value[key] === 'string') &&
    ['createdAt', 'updatedAt', 'usedCount'].every(
      (key) => value[key] === undefined || (typeof value[key] === 'number' && Number.isFinite(value[key]))
    ) &&
    (value.starred === undefined || typeof value.starred === 'boolean') &&
    (value.avatar === undefined || isImageSource(value.avatar)) &&
    (value.backgroundImage === undefined || isImageSource(value.backgroundImage)) &&
    (value.tags === undefined || (Array.isArray(value.tags) && value.tags.every((tag) => typeof tag === 'string'))) &&
    (value.screenshots === undefined || (Array.isArray(value.screenshots) && value.screenshots.every(isImageSource)))
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isImageSource(value: unknown): value is ImageSource {
  return (
    isRecord(value) &&
    ((value.type === 'url' && typeof value.url === 'string') ||
      (value.type === 'storage-key' && typeof value.storageKey === 'string'))
  )
}

export function searchCopilots(copilots: readonly CopilotDetail[], search: string): CopilotDetail[] {
  const query = search.trim().toLowerCase()
  return copilots.filter(
    (copilot) =>
      !query ||
      [copilot.name, copilot.prompt, copilot.description ?? ''].some((value) => value.toLowerCase().includes(query))
  )
}

/** Owns saved Copilot definitions and serializes mutations and resource scans. */
export class CopilotService {
  private snapshot: CopilotSnapshot = { copilots: [], isLoading: true, error: null }
  private records: CopilotDetail[] = []
  private hydrated = false
  private hydrationPromise: Promise<void> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  private readonly definitions: CopilotDefinitionRepository

  constructor(private readonly options: CopilotServiceOptions) {
    this.now = options.now ?? Date.now
    this.definitions = new CopilotDefinitionRepository(options.storage)
  }

  getSnapshot = (): CopilotSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  hydrate(): Promise<void> {
    if (this.hydrated) return Promise.resolve()
    if (!this.hydrationPromise) {
      const hydration = this.enqueue(() => this.ensureHydrated())
      this.hydrationPromise = hydration
      void hydration
        .finally(() => {
          if (this.hydrationPromise === hydration) this.hydrationPromise = null
        })
        .catch(() => undefined)
    }
    return this.hydrationPromise
  }

  reload(): Promise<void> {
    return this.enqueue(() => this.read(true))
  }

  upsert(copilot: CopilotDetail, options: CopilotSaveOptions = {}): Promise<CopilotDetail> {
    return this.enqueue(async () => {
      await this.ensureHydrated()
      if (options.memoryEnabled !== undefined && !this.options.memoryLifecycle)
        throw new Error('Copilot memory is unavailable')
      const previousRecords = this.records
      const saved = await this.writeCopilot(copilot)
      if (options.memoryEnabled !== undefined)
        try {
          await this.options.memoryLifecycle?.setCopilotMemoryEnabled(saved, options.memoryEnabled)
        } catch (error) {
          try {
            await this.persist(previousRecords)
            this.publishRecords()
          } catch (rollbackError) {
            await this.read(true).catch(() => undefined)
            throw new Error('Copilot definition could not be restored after a memory save failure', {
              cause: rollbackError instanceof Error ? rollbackError : error,
            })
          }
          throw error
        }
      return saved
    })
  }

  addFeatured(copilot: CopilotDetail): Promise<CopilotDetail> {
    return this.upsert({
      id: copilot.id,
      name: copilot.name,
      prompt: copilot.prompt,
      avatar: copilot.avatar ?? (copilot.picUrl ? { type: 'url', url: copilot.picUrl } : undefined),
      backgroundImage: copilot.backgroundImage,
      description: copilot.description,
    })
  }

  remove(id: string): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureHydrated()
      const records = this.records.filter((copilot) => copilot.id !== id)
      const commitRemoval = () => this.persist(records, new Set(), new Set([id]))
      if (this.options.memoryLifecycle) await this.options.memoryLifecycle.retireCopilot(id, commitRemoval)
      else await commitRemoval()
      this.records = records
      this.publishRecords()
    })
  }

  setStarred(id: string, starred: boolean): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureHydrated()
      const copilot = this.records.find((record) => record.id === id)
      if (!copilot) return
      await this.writeCopilot({ ...copilot, starred })
    })
  }

  withStorageLock<T>(operation: (scope: CopilotStorageScope) => Promise<T>): Promise<T> {
    return this.enqueue(() => operation({ reload: () => this.read(true) }), false)
  }

  private enqueue<T>(operation: () => Promise<T>, reportError = true): Promise<T> {
    const pending = this.queue
      .catch(() => undefined)
      .then(operation)
      .catch((error: unknown) => {
        if (reportError) this.reportError(error)
        throw error
      })
    this.queue = pending
    // Subscribers receive failures even when a host starts hydration without awaiting it.
    void pending.catch(() => undefined)
    return pending
  }

  private async ensureHydrated(): Promise<void> {
    if (!this.hydrated) await this.read()
  }

  private async read(forceReload = false): Promise<void> {
    this.hydrated = false
    this.publish({ ...this.snapshot, isLoading: true, error: null })
    try {
      const stored = forceReload ? await this.definitions.reload() : await this.definitions.read()
      if (!stored.every(isCopilotDetail)) {
        throw new Error('Invalid saved Copilots')
      }
      this.records = stored ?? []
      this.hydrated = true
      this.publishRecords()
    } catch (error) {
      this.reportError(error)
      throw error
    }
  }

  private reportError(cause: unknown): void {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    if (this.snapshot.error !== error || this.snapshot.isLoading) {
      this.publish({ ...this.snapshot, isLoading: false, error })
    }
  }

  private async writeCopilot(copilot: CopilotDetail): Promise<CopilotDetail> {
    const name = copilot.name.trim()
    const prompt = copilot.prompt.trim()
    if (!copilot.id || !name || !prompt) throw new Error('Copilot name and prompt are required')
    const previous = this.records.find((record) => record.id === copilot.id)
    const now = this.now()
    const next: CopilotDetail = {
      ...previous,
      ...copilot,
      name,
      prompt,
      ...(copilot.description === undefined ? {} : { description: copilot.description.trim() }),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    const records = previous
      ? this.records.map((record) => (record.id === next.id ? next : record))
      : [next, ...this.records]
    await this.persist(records, new Set([next.id]))
    return next
  }

  private async persist(
    records: CopilotDetail[],
    changedIds: ReadonlySet<string> = new Set(records.map((record) => record.id)),
    deletedIds: ReadonlySet<string> = new Set()
  ): Promise<void> {
    await this.definitions.replaceAll(records, changedIds, deletedIds)
    this.records = records
    this.publishRecords()
  }

  private publishRecords(): void {
    this.publish({
      copilots: [
        ...this.records.filter((copilot) => copilot.starred),
        ...this.records.filter((copilot) => !copilot.starred),
      ],
      isLoading: false,
      error: null,
    })
  }

  private publish(snapshot: CopilotSnapshot): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}
