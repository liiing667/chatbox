import { Box, Button, Loader, Stack, Text } from '@mantine/core'
import { createFileRoute } from '@tanstack/react-router'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { CONVERSATION_PNG_CHANNELS } from '@shared/conversation-png'
import '../conversation-export/export.css'

export const Route = createFileRoute('/conversation-png-viewer/')({
  component: ConversationPngViewer,
  validateSearch: (search: Record<string, unknown>): { path?: string } => ({
    path: typeof search.path === 'string' ? search.path : undefined,
  }),
})

/**
 * Viewer tile height in image rows. Each tile is fetched independently from the
 * main process, so the renderer never allocates the full (up to 100k-row)
 * raster; only the few tiles around the scroll position stay in memory.
 */
const TILE_ROWS = 1024
const OVERSCAN_PX = TILE_ROWS

interface OpenMeta {
  token: string
  width: number
  height: number
  rowBytes: number
}

interface RegionResponse {
  startRow: number
  height: number
  width: number
  rgbaBase64: string
}

function ConversationPngViewer() {
  const { path } = Route.useSearch()
  const [meta, setMeta] = useState<OpenMeta | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!path) {
      setError('Missing PNG path')
      return
    }
    window.electronAPI
      .invoke(CONVERSATION_PNG_CHANNELS.open, { filePath: path })
      .then((result: OpenMeta) => {
        if (!cancelled) setMeta(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [path])

  useEffect(() => {
    return () => {
      if (meta) void window.electronAPI.invoke(CONVERSATION_PNG_CHANNELS.close, meta.token)
    }
  }, [meta])

  const saveAgain = useCallback(async () => {
    if (!meta) return
    setSaving(true)
    try {
      // The main process copies the original complete file byte-for-byte, so
      // re-saving yields the same full image rather than a re-rendered one.
      await window.electronAPI.invoke(CONVERSATION_PNG_CHANNELS.saveCopy, meta.token)
    } finally {
      setSaving(false)
    }
  }, [meta])

  if (error) {
    return (
      <Box p="xl">
        <Text color="red">{error}</Text>
      </Box>
    )
  }
  if (!meta) {
    return (
      <Box p="xl">
        <Loader />
      </Box>
    )
  }

  const tileCount = Math.ceil(meta.height / TILE_ROWS)
  return (
    <Stack h="100vh" gap={0}>
      <Box
        style={{
          padding: '10px 16px',
          borderBottom: '1px solid #e5e7eb',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          background: '#fff',
        }}
      >
        <Text size="sm" c="dimmed">
          {meta.width} × {meta.height} px
        </Text>
        <Button size="xs" loading={saving} onClick={saveAgain}>
          Save complete PNG again
        </Button>
      </Box>
      <Box
        ref={scrollRef}
        className="conversation-png-viewer-root"
        style={{ flex: 1, overflow: 'auto', background: '#f3f4f6' }}
      >
        <Box style={{ width: meta.width, margin: '0 auto', position: 'relative' }}>
          {Array.from({ length: tileCount }, (_, index) => (
            <ViewerTile
              key={index}
              token={meta.token}
              width={meta.width}
              startRow={index * TILE_ROWS}
              rowCount={Math.min(TILE_ROWS, meta.height - index * TILE_ROWS)}
              scrollRef={scrollRef}
            />
          ))}
        </Box>
      </Box>
    </Stack>
  )
}

function ViewerTile({
  token,
  width,
  startRow,
  rowCount,
  scrollRef,
}: {
  token: string
  width: number
  startRow: number
  rowCount: number
  scrollRef: RefObject<HTMLDivElement | null>
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [visible, setVisible] = useState(false)
  const tileRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const scroller = scrollRef.current
    const element = tileRef.current
    if (!scroller || !element) return
    const evaluate = () => {
      const scrollTop = scroller.scrollTop
      const viewportBottom = scrollTop + scroller.clientHeight
      const top = startRow
      const bottom = startRow + rowCount
      const inView = bottom >= scrollTop - OVERSCAN_PX && top <= viewportBottom + OVERSCAN_PX
      setVisible(inView)
      // Evict tiles that scrolled well out of range so the viewer never
      // accumulates the whole 100k-row raster. They are refetched on demand.
      if (!inView) setDataUrl((current) => (current ? null : current))
    }
    evaluate()
    scroller.addEventListener('scroll', evaluate, { passive: true })
    return () => scroller.removeEventListener('scroll', evaluate)
  }, [scrollRef, startRow, rowCount])

  useEffect(() => {
    if (!visible || dataUrl) return
    let cancelled = false
    window.electronAPI
      .invoke(CONVERSATION_PNG_CHANNELS.region, { token, startRow, rowCount })
      .then((region: RegionResponse) => {
        if (cancelled) return
        const raw = base64ToRgba(region.rgbaBase64)
        const canvas = document.createElement('canvas')
        canvas.width = region.width
        canvas.height = region.height
        const context = canvas.getContext('2d')
        if (!context) throw new Error('Canvas 2D context unavailable')
        const imageData = new ImageData(new Uint8ClampedArray(raw), region.width, region.height)
        context.putImageData(imageData, 0, 0)
        setDataUrl(canvas.toDataURL('image/png'))
      })
    return () => {
      cancelled = true
    }
  }, [visible, dataUrl, token, startRow, rowCount])

  return (
    <div
      ref={tileRef}
      style={{
        width,
        height: rowCount,
        // Reserve full tile space so scroll geometry matches the complete image.
        background: '#fff',
        borderBottom: '1px dashed #d1d5db',
      }}
    >
      {dataUrl ? (
        <img src={dataUrl} width={width} height={rowCount} alt="" style={{ display: 'block' }} />
      ) : (
        <Box style={{ height: rowCount, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Loader size="sm" />
        </Box>
      )}
    </div>
  )
}

function base64ToRgba(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}
