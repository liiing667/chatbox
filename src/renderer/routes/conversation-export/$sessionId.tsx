import { Box, Text } from '@mantine/core'
import { decodeSessionTree } from '@chatbox/core/session/session-tree'
import { MessageRoleEnum, type Message, type MessageContentParts } from '@shared/types'
import { CONVERSATION_EXPORT_WIDTH } from '@shared/conversation-png'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import Markdown from '@/components/Markdown'
import { currentBlobStorage } from '@/adapters/CurrentBlobStorage'
import platform from '@/platform'
import './export.css'

export const Route = createFileRoute('/conversation-export/$sessionId')({
  component: ConversationExportPage,
})

interface ExportBridge {
  ready: Promise<void>
  measure(): { width: number; height: number }
  scrollTo(scrollTop: number): Promise<void>
}

declare global {
  interface Window {
    chatboxConversationExport?: ExportBridge
  }
}

/**
 * Resolve once every image in the export document has either decoded or failed,
 * and web fonts are ready. This guarantees the capture never emits blank
 * placeholders for async images and that code/math typography is final.
 */
async function waitForImagesAndFonts(): Promise<void> {
  const fontsReady =
    (document as Document & { fonts?: { ready: Promise<unknown> } }).fonts?.ready ?? Promise.resolve()
  await fontsReady.catch(() => undefined)
  const images = Array.from(document.images)
  await Promise.all(
    images.map((image) =>
      image.complete
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            image.addEventListener('load', () => resolve(), { once: true })
            image.addEventListener('error', () => resolve(), { once: true })
          })
    )
  )
  // One more frame so size changes from decoded images are laid out.
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

function ConversationExportPage() {
  const { sessionId } = Route.useParams()
  const [messages, setMessages] = useState<Message[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    platform
      .getSessionRowStore()
      .readSnapshot(sessionId)
      .then((snapshot) => {
        if (cancelled) return
        if (!snapshot) {
          setError(`Session not found: ${sessionId}`)
          return
        }
        // Decode the active path through forks/threads so the exported message
        // sequence is exactly the order the conversation shows on screen.
        const decoded = decodeSessionTree(snapshot.rows)
        if (!decoded.ok) {
          setError(`Could not decode conversation: ${decoded.reason}`)
          return
        }
        setMessages(decoded.session.messages)
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  // Install the imperative bridge driven by the hidden capture window.
  useEffect(() => {
    if (!messages || error) return
    const ready = waitForImagesAndFonts()
    window.chatboxConversationExport = {
      ready,
      measure: () => ({ width: document.documentElement.clientWidth, height: document.documentElement.scrollHeight }),
      scrollTo: (scrollTop: number) =>
        new Promise<void>((resolve) => {
          window.scrollTo({ top: scrollTop, behavior: 'instant' as ScrollBehavior })
          // Double rAF ensures layout and paint have observed the new offset.
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }),
    }
  }, [messages, error])

  const body = useMemo(() => {
    if (error) return <Text color="red">Export failed: {error}</Text>
    if (!messages) return <Text>Loading conversation…</Text>
    return messages.map((message, index) => <StaticMessage key={`${message.id}-${index}`} message={message} />)
  }, [messages, error])

  return (
    <Box
      id="conversation-export-root"
      style={{
        width: CONVERSATION_EXPORT_WIDTH,
        minHeight: '100vh',
        background: '#ffffff',
        color: '#1a1a1a',
        padding: '32px 40px',
        boxSizing: 'border-box',
        // The capture document must never virtualize or clip the transcript.
        overflow: 'visible',
      }}
    >
      {body}
    </Box>
  )
}

function StaticMessage({ message }: { message: Message }) {
  const isUser = message.role === MessageRoleEnum.User
  const parts = message.contentParts ?? []
  return (
    <Box
      style={{
        marginBottom: 28,
        padding: '16px 20px',
        borderRadius: 12,
        border: '1px solid #e5e7eb',
        background: isUser ? '#f3f6fb' : '#ffffff',
      }}
    >
      <Text size="xs" c="dimmed" style={{ marginBottom: 8, textTransform: 'capitalize' }}>
        {message.role}
      </Text>
      {parts.map((part, index) => (
        <StaticPart key={`${message.id}-part-${index}`} part={part} />
      ))}
      {parts.length === 0 && message.content ? <Markdown forceColorScheme="light">{message.content}</Markdown> : null}
    </Box>
  )
}

function StaticPart({ part }: { part: MessageContentParts[number] }) {
  const [imageSrc, setImageSrc] = useState<string | null>(null)

  useEffect(() => {
    if (part.type !== 'image') return
    let cancelled = false
    const resolveSrc = async () => {
      if (part.storageKey) {
        const base64 = await currentBlobStorage.get(part.storageKey).catch(() => null)
        if (cancelled) return
        if (base64) setImageSrc(base64)
        else if (part.url) setImageSrc(part.url)
      } else if (part.url) {
        setImageSrc(part.url)
      }
    }
    void resolveSrc()
    return () => {
      cancelled = true
    }
  }, [part])

  switch (part.type) {
    case 'text':
      if (part.protocolOnly) return null
      return <Markdown forceColorScheme="light">{part.text}</Markdown>
    case 'image':
      if (!imageSrc) return <Box style={{ height: 120, background: '#f3f4f6', borderRadius: 8 }} />
      return (
        <Box style={{ marginBottom: 12 }}>
          {/* No background fill: transparent images preserve their alpha. */}
          <img src={imageSrc} alt="" style={{ maxWidth: 320, maxHeight: 320, objectFit: 'contain' }} />
        </Box>
      )
    case 'reasoning':
      if (!part.text || part.protocolOnly) return null
      return (
        <Box
          style={{
            marginBottom: 12,
            padding: '10px 14px',
            borderLeft: '3px solid #c7d2fe',
            background: '#f8fafc',
            color: '#475569',
            fontSize: 13,
          }}
        >
          <Markdown forceColorScheme="light">{part.text}</Markdown>
        </Box>
      )
    case 'tool-call':
      return (
        <Box
          style={{
            marginBottom: 12,
            padding: '8px 12px',
            background: '#f9fafb',
            border: '1px solid #e5e7eb',
            borderRadius: 8,
            fontFamily: 'monospace',
            fontSize: 12,
          }}
        >
          {part.toolName}
        </Box>
      )
    default:
      return null
  }
}
