import type { Message, MessageContentToolCallPart } from '../../types/session'

export const SNAPSHOT_INTERRUPTED_REASON = 'snapshot-interrupted'

export function snapshotStreamingMessage(message: Message): Message {
  return {
    ...message,
    contentParts: message.contentParts.map((part) => ({ ...part })),
    status: message.status?.map((status) => ({ ...status })),
  }
}

function isIncompleteToolCall(part: Message['contentParts'][number]): part is MessageContentToolCallPart {
  return part.type === 'tool-call' && (part.state === 'call' || part.state === 'paused')
}

/**
 * Freezes a message that was still being generated into a static snapshot.
 *
 * Completed text, reasoning and tool results are kept byte-for-byte. Tool
 * calls that had not produced an outcome yet are marked as interrupted so the
 * copied conversation never claims an execution succeeded and never resumes
 * work that belongs to the source conversation. The interruption outcome is
 * deliberately an error, not a fabricated success result, and it keeps the
 * call/result pair complete for the next model request.
 */
export function snapshotInterruptedMessage(message: Message): Message {
  const contentParts = message.contentParts.map((part): Message['contentParts'][number] => {
    if (!isIncompleteToolCall(part)) return part
    const interrupted: MessageContentToolCallPart = {
      ...part,
      state: 'error',
      result: {
        interrupted: true,
        reason: SNAPSHOT_INTERRUPTED_REASON,
        message: 'This tool call was interrupted when the conversation snapshot was saved.',
      },
      resultProviderMetadata: undefined,
      pauseReason: undefined,
    }
    return interrupted
  })
  return {
    ...message,
    generating: false,
    isStreamingMode: false,
    status: undefined,
    finishReason: 'canceled',
    contentParts,
  }
}
