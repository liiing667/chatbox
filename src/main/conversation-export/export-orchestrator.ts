import { PngStreamEncoder } from './png-stream-encoder'
import { bgraToRgba, cropStripToHeight, planTiles } from './tile-math'
import type {
  ByteSink,
  CaptureSurface,
  CaptureSurfaceFactory,
  ExportConversationOptions,
  ExportConversationResult,
} from './types'

export const DEFAULT_VIEWPORT_HEIGHT = 2048

export interface OrchestratorDeps {
  surfaceFactory: CaptureSurfaceFactory
  createSink: () => ByteSink
  viewportHeight?: number
}

/**
 * Drives the full, memory-bounded conversation export:
 *
 * 1. Open a hidden fixed-width renderer with the static export document.
 * 2. Measure the document once; its CSS pixel size is the PNG pixel size.
 * 3. For each viewport-sized tile: scroll, settle, capture, convert BGRA->RGBA,
 *    crop the final tile, and stream it into the PNG encoder.
 * 4. Finish the PNG and close both the sink and the hidden window.
 *
 * Only one tile bitmap is live at a time, so added memory is bounded by the
 * viewport area rather than the (potentially 100k-row) full document.
 */
export async function exportConversationPng(
  deps: OrchestratorDeps,
  options: ExportConversationOptions
): Promise<ExportConversationResult> {
  const viewportHeight = options.viewportHeight ?? deps.viewportHeight ?? DEFAULT_VIEWPORT_HEIGHT
  const { signal, onProgress } = options
  const sink = deps.createSink()
  let surface: CaptureSurface | null = null
  let bytesWritten = 0
  const countingSink: ByteSink = {
    write: async (bytes) => {
      throwIfAborted(signal)
      await sink.write(bytes)
      bytesWritten += bytes.length
    },
    close: () => sink.close(),
  }
  try {
    throwIfAborted(signal)
    surface = await deps.surfaceFactory.openExportSurface({
      sessionId: options.sessionId,
      width: options.width,
      viewportHeight,
    })
    const documentSize = await surface.measureDocument()
    if (documentSize.width !== options.width) {
      throw new Error(`Export document width ${documentSize.width} != requested ${options.width}`)
    }
    if (documentSize.height <= 0) {
      throw new Error('Refusing to export an empty conversation document')
    }
    const tiles = planTiles(documentSize.height, viewportHeight)
    const encoder = new PngStreamEncoder({
      width: documentSize.width,
      height: documentSize.height,
      write: (bytes) => countingSink.write(bytes),
    })
    await encoder.begin()
    let rowsEncoded = 0
    for (const tile of tiles) {
      throwIfAborted(signal)
      await surface.scrollTo(tile.scrollTop)
      const captured = await surface.captureViewport()
      if (captured.width !== documentSize.width) {
        throw new Error(`Captured tile width ${captured.width} != document width ${documentSize.width}`)
      }
      const cropped = cropStripToHeight(captured, tile.height)
      const rgba = bgraToRgba(cropped)
      await encoder.addTile({ data: rgba, width: cropped.width, height: cropped.height })
      rowsEncoded += cropped.height
      onProgress?.({ rowsEncoded, totalRows: documentSize.height })
      // `rgba` goes out of scope at the next iteration; the encoder already
      // copied its bytes into per-row filtered buffers, so the capture backing
      // store is collectible before the next tile allocates.
    }
    throwIfAborted(signal)
    await encoder.finish()
    await countingSink.close()
    return { width: documentSize.width, height: documentSize.height, bytes: bytesWritten }
  } catch (error) {
    // Best-effort cleanup; never mask the original failure.
    await safeClose(countingSink)
    throw error
  } finally {
    if (surface) await surface.destroy().catch(() => undefined)
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Conversation export aborted', 'AbortError')
  }
}

async function safeClose(sink: ByteSink): Promise<void> {
  try {
    await sink.close()
  } catch {
    // Closing a sink that was never fully written is allowed to fail during
    // error cleanup; the caller still receives the original error.
  }
}
