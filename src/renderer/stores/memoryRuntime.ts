import { CopilotDefinitionRepository } from '@chatbox/core/application/copilots'
import {
  AGENT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORIES_STORAGE_KEY,
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  COPILOT_MEMORY_TOKENS_STORAGE_KEY,
  type CopilotMemoryOwner,
  MemoryService,
} from '@chatbox/core/application/memory'
import type { CopilotDetail } from '@shared/types'
import { type CopilotMemoryStateToken, parseCopilotMemoryStateTokens } from '@shared/types/agent-persona'
import { getDefaultStore } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import storage from '@/storage'
import { nonSessionStorageKey } from '@/storage/non-session-key'

/**
 * An `atomWithStorage` that also keeps its current value in a module-level mirror.
 * The atom only touches storage once a React component subscribes, so non-React
 * callers resolving a session's memory scope read the mirror to see UI edits
 * while their persistence is still pending.
 */
function createMirroredListAtom<T>(
  key: string,
  write: (value: T[]) => Promise<void>,
  remove: () => Promise<void>,
  parse?: (value: unknown) => T[]
) {
  let current: T[] | undefined
  let pendingRead: Promise<T[]> | undefined
  let replacingFromStorage = false

  /** Load the persisted list once; a write landing meanwhile is newer and wins. */
  const read = (storageKey: string = key, initialValue: T[] = []): Promise<T[]> => {
    if (current !== undefined) return Promise.resolve(current)
    pendingRead ??= storage
      .getItem<unknown>(storageKey, initialValue, { persistInitialValue: true })
      .then((stored) => {
        if (current === undefined) current = parse ? parse(stored) : (stored as T[])
        return current
      })
      .finally(() => {
        pendingRead = undefined
      })
    return pendingRead
  }

  const listAtom = atomWithStorage<T[]>(key, [], {
    getItem: read,
    setItem(_storageKey: string, value: T[]): Promise<void> {
      current = value
      if (replacingFromStorage) return Promise.resolve()
      return write(value)
    },
    removeItem(): Promise<void> {
      current = []
      return remove()
    },
  })

  const update = (updater: (items: T[]) => T[]): Promise<void> => {
    const store = getDefaultStore()
    if (current !== undefined) return store.set(listAtom, updater(current))
    // One hydration read resolves for every mutation waiting on it, so build on the
    // mirror rather than that shared value: otherwise the second mutation restarts
    // from the pre-hydration list and drops the first.
    return read().then((items) => store.set(listAtom, updater(current ?? items)))
  }

  const reload = async (): Promise<T[]> => {
    await pendingRead?.catch(() => undefined)
    current = undefined
    const value = await read()
    replacingFromStorage = true
    try {
      await getDefaultStore().set(listAtom, value)
    } finally {
      replacingFromStorage = false
    }
    return value
  }
  return { atom: listAtom, read, update, reload, peek: () => current }
}

/** Keep preference writes durable and ordered. */
function createMemoryPreferenceWriter<T>(write: (value: T[]) => Promise<void>): (value: T[]) => Promise<void> {
  let pending: Promise<void> = Promise.resolve()
  return (value) => {
    const written = pending.then(() => write(value))
    pending = written.catch(() => undefined)
    return written
  }
}

const copilotDefinitionRepository = new CopilotDefinitionRepository({
  get: <T>(key: string) => storage.getItemRaw<T>(key),
  set: <T>(key: string, value: T) => storage.setItemNow(key, value),
  remove: (key) => storage.removeItem(key),
  keys: () => storage.getAllKeys(),
})

const myCopilotsAtom = atomWithStorage<CopilotDetail[]>('myCopilots', [], {
  // Persistence is owned by CopilotDefinitionRepository; this storage adapter
  // only makes React's atom hydration use the same serialized mirror.
  getItem: () => myCopilots.read(),
  setItem: () => Promise.resolve(),
  removeItem: () => Promise.resolve(),
})
let copilotMirrorCurrent: CopilotDetail[] | undefined

function publishCopilotDefinitions(records: CopilotDetail[]): void {
  copilotMirrorCurrent = records
  getDefaultStore().set(myCopilotsAtom, records)
}

// Test harnesses and legacy callers may prime the Jotai atom directly. Keep the
// module mirror aligned so the serialized definition lock builds on that value.
getDefaultStore().sub(myCopilotsAtom, () => {
  copilotMirrorCurrent = getDefaultStore().get(myCopilotsAtom)
})

const myCopilots = {
  atom: myCopilotsAtom,
  peek: () => copilotMirrorCurrent,
  async read(): Promise<CopilotDetail[]> {
    if (copilotMirrorCurrent !== undefined) return copilotMirrorCurrent
    const records = await copilotDefinitionRepository.read()
    publishCopilotDefinitions(records)
    return records
  },
  async update(updater: (items: CopilotDetail[]) => CopilotDetail[]): Promise<CopilotDetail[]> {
    const current = await this.read()
    const next = updater(current)
    publishCopilotDefinitions(next)
    try {
      await copilotDefinitionRepository.replaceAll(next)
    } catch (error) {
      publishCopilotDefinitions(current)
      throw error
    }
    return next
  },
  async reload(): Promise<CopilotDetail[]> {
    const records = await copilotDefinitionRepository.reload()
    publishCopilotDefinitions(records)
    return records
  },
}
const memoryOwners = createMirroredListAtom<CopilotMemoryOwner>(
  COPILOT_MEMORY_OWNERS_STORAGE_KEY,
  createMemoryPreferenceWriter<CopilotMemoryOwner>((value) =>
    storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_OWNERS_STORAGE_KEY), value)
  ),
  () => storage.removeItem(nonSessionStorageKey(COPILOT_MEMORY_OWNERS_STORAGE_KEY))
)
const memoryTokens = createMirroredListAtom<CopilotMemoryStateToken>(
  COPILOT_MEMORY_TOKENS_STORAGE_KEY,
  createMemoryPreferenceWriter<CopilotMemoryStateToken>((value) =>
    storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_TOKENS_STORAGE_KEY), value)
  ),
  () => storage.removeItem(nonSessionStorageKey(COPILOT_MEMORY_TOKENS_STORAGE_KEY)),
  parseCopilotMemoryStateTokens
)

export async function getCopilotName(copilotId: string): Promise<string | undefined> {
  return (await myCopilots.read()).find((copilot) => copilot.id === copilotId)?.name
}

export const reloadCopilotDefinitions = async (): Promise<void> => {
  await myCopilots.reload()
}

/** Read the assembled Copilot projection for backup/export and other KV readers. */
export const readCopilotDefinitions = async (): Promise<CopilotDetail[]> => myCopilots.read()

export { myCopilotsAtom }
export const copilotMemoryOwnersAtom = memoryOwners.atom
export const copilotMemoryTokensAtom = memoryTokens.atom

export const rendererMemoryService = new MemoryService({
  storage: {
    get: <T>(key: string) => storage.getItemRaw<T>(key),
    set: <T>(key: string, value: T): Promise<void> => {
      switch (key) {
        case AGENT_MEMORIES_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(AGENT_MEMORIES_STORAGE_KEY), value)
        case COPILOT_MEMORIES_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORIES_STORAGE_KEY), value)
        case COPILOT_MEMORY_OWNERS_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_OWNERS_STORAGE_KEY), value)
        case COPILOT_MEMORY_TOKENS_STORAGE_KEY:
          return storage.setItemNow(nonSessionStorageKey(COPILOT_MEMORY_TOKENS_STORAGE_KEY), value)
        default:
          return Promise.reject(new Error('Unsupported memory storage key'))
      }
    },
  },
  preferenceLists: { owners: memoryOwners, tokens: memoryTokens },
})

let definitionMutation: Promise<unknown> = Promise.resolve()

export interface CopilotDefinitionStorageScope {
  reload(): Promise<void>
}

/** Serialize definition mutations and memory retirement. */
export function withCopilotDefinitionsLock<T>(
  operation: (scope: CopilotDefinitionStorageScope) => Promise<T>
): Promise<T> {
  const run = definitionMutation.then(async () => {
    await Promise.allSettled([myCopilots.read()])
    return operation({
      reload: async () => {
        await myCopilots.reload()
      },
    })
  })
  definitionMutation = run.catch(() => undefined)
  return run
}

function mergeCopilotDefinition(copilots: CopilotDetail[], target: CopilotDetail, now: number): CopilotDetail[] {
  const existingIndex = copilots.findIndex((copilot) => copilot.id === target.id)
  if (existingIndex === -1) {
    const saved: CopilotDetail = { ...target, createdAt: target.createdAt ?? now, updatedAt: now }
    return [saved, ...copilots]
  }

  return copilots.map((copilot, index) => {
    if (index !== existingIndex) return copilot
    return {
      ...copilot,
      ...target,
      id: copilot.id,
      createdAt: copilot.createdAt ?? target.createdAt ?? now,
      updatedAt: now,
    }
  })
}

export function addOrUpdateMyCopilot(target: CopilotDetail): Promise<void> {
  return withCopilotDefinitionsLock(() => myCopilots.update((copilots) => mergeCopilotDefinition(copilots, target, Date.now())))
}

/**
 * Persist a Copilot definition and its memory scope as one user-confirmed save.
 * If the memory preference write fails, the previous definition is restored and
 * the memory service rolls back its own preference records. The next retry can
 * therefore apply the complete new instruction together with the new scope.
 */
export async function saveCopilotWithMemory(
  target: CopilotDetail,
  memoryEnabled: boolean
): Promise<void> {
  return withCopilotDefinitionsLock(async () => {
    const previous = await myCopilots.read()
    try {
      await myCopilots.update((copilots) => mergeCopilotDefinition(copilots, target, Date.now()))
      await rendererMemoryService.setCopilotMemoryEnabled({ id: target.id, name: target.name }, memoryEnabled)
    } catch (error) {
      const [definitionRollback] = await Promise.allSettled([
        myCopilots.update(() => previous),
        Promise.allSettled([memoryOwners.reload(), memoryTokens.reload()]),
      ])
      if (definitionRollback.status === 'rejected') {
        throw new Error('Copilot definition could not be restored after a combined save failure', {
          cause: definitionRollback.reason instanceof Error ? definitionRollback.reason : error,
        })
      }
      throw error
    }
  })
}

export function removeMyCopilot(id: string): Promise<void> {
  return withCopilotDefinitionsLock(async () => {
    const previous = await myCopilots.read()
    await rendererMemoryService.retireCopilot(
      id,
      () => myCopilots.update((copilots) => copilots.filter((copilot) => copilot.id !== id)),
      async () => {
        await myCopilots.update(() => previous)
        await myCopilots.reload()
      }
    )
  })
}
