import type { Message } from '../types'

/**
 * Stable lightweight fingerprint for a bounded message projection. It is a
 * race token, not a security hash: callers compare the projection captured
 * before a long model operation with the current committed projection.
 */
export function hashMessageProjection(messages: readonly Message[]): string {
  const canonical = JSON.stringify(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      contentParts: message.contentParts,
    })),
  )

  let hash1 = 0x811c9dc5
  let hash2 = 0x9e3779b9
  for (let index = 0; index < canonical.length; index += 1) {
    const code = canonical.charCodeAt(index)
    hash1 = Math.imul(hash1 ^ code, 0x01000193) >>> 0
    hash2 = Math.imul(hash2 + code + ((hash2 << 6) | (hash2 >>> 26)), 0x85ebca6b) >>> 0
  }
  return `${hash1.toString(16).padStart(8, '0')}:${hash2.toString(16).padStart(8, '0')}:${canonical.length}`
}
