import { dialog, ipcMain } from 'electron'
import { AtomicFileSink } from './atomic-file-sink'
import { ElectronCaptureSurfaceFactory } from './electron-capture-surface'
import { exportConversationPng, DEFAULT_VIEWPORT_HEIGHT } from './export-orchestrator'
import { open } from 'node:fs/promises'
import { readPngChunkIndex, readPngMeta, readPngRegion } from './png-reader'
import type { PngFileMeta } from './png-reader'
import type { ExportProgress } from './types'
import { CONVERSATION_PNG_CHANNELS, CONVERSATION_EXPORT_WIDTH } from '@shared/conversation-png'

interface StartRequest {
  sessionId: string
  /** Suggested file name without directory. */
  filename: string
  /** Cancelable job token from the begin channel. */
  token?: string
}

interface StartResponse {
  ok: boolean
  canceled?: boolean
  filePath?: string
  width?: number
  height?: number
  error?: string
}

interface OpenViewerRequest {
  filePath: string
}

interface RegionRequest {
  token: string
  startRow: number
  rowCount: number
}

/** One active export, keyed by an opaque token so it can be canceled. */
interface ExportJob {
  controller: AbortController
}

/** An opened PNG for the in-app viewer; raw pixels are never sent whole. */
interface ViewerEntry {
  filePath: string
  handle: Awaited<ReturnType<typeof open>>
  meta: PngFileMeta
}

/**
 * Owns the lifecycle of PNG exports and viewer sessions. All large pixel
 * buffers stay inside main-process tile operations; the renderer only ever
 * receives small row windows.
 */
export class ConversationPngService {
  private readonly jobs = new Map<string, ExportJob>()
  private readonly viewers = new Map<string, ViewerEntry>()
  private readonly surfaceFactory = new ElectronCaptureSurfaceFactory()

  register(): void {
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.begin, () => this.beginExport())
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.start, (event, request: StartRequest) =>
      this.startExport(event.sender, request)
    )
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.cancel, (_event, token: string) => this.cancelExport(token))
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.open, (_event, request: OpenViewerRequest) =>
      this.openViewer(request)
    )
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.region, (_event, request: RegionRequest) =>
      this.readRegion(request)
    )
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.close, (_event, token: string) => this.closeViewer(token))
    ipcMain.handle(CONVERSATION_PNG_CHANNELS.saveCopy, (_event, token: string) => this.saveCopy(token))
  }

  /**
   * Register a cancelable export job and return its token before any dialog or
   * capture work starts. The renderer keeps the token so a user can abort a
   * long export even while the save dialog or tile capture is in flight.
   */
  private beginExport(): { token: string } {
    const token = createToken()
    this.jobs.set(token, { controller: new AbortController() })
    return { token }
  }

  private async startExport(sender: Electron.WebContents, request: StartRequest): Promise<StartResponse> {
    const job = request.token ? this.jobs.get(request.token) : undefined
    if (request.token && !job) {
      return { ok: false, error: 'Unknown or already-finished export token' }
    }
    const controller = job?.controller ?? new AbortController()
    const token = request.token ?? createToken()
    if (!job) this.jobs.set(token, { controller })
    const selected = await dialog.showSaveDialog({
      defaultPath: request.filename.endsWith('.png') ? request.filename : `${request.filename}.png`,
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    })
    if (selected.canceled || !selected.filePath || sender.isDestroyed()) {
      if (!job) this.jobs.delete(token)
      return { ok: false, canceled: true }
    }
    const sink = new AtomicFileSink({ destinationPath: selected.filePath })
    const sendProgress = (progress: ExportProgress): void => {
      if (!sender.isDestroyed()) sender.send(CONVERSATION_PNG_CHANNELS.progress, { token, ...progress })
    }
    try {
      const result = await exportConversationPng(
        {
          surfaceFactory: this.surfaceFactory,
          createSink: () => sink,
          viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
        },
        {
          sessionId: request.sessionId,
          width: CONVERSATION_EXPORT_WIDTH,
          onProgress: sendProgress,
          signal: controller.signal,
        }
      )
      return { ok: true, filePath: selected.filePath, width: result.width, height: result.height }
    } catch (error) {
      await sink.discard().catch(() => undefined)
      if (controller.signal.aborted) return { ok: false, canceled: true, error: 'Aborted' }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.jobs.delete(token)
    }
  }

  private cancelExport(token: string): { ok: boolean } {
    this.jobs.get(token)?.controller.abort()
    return { ok: true }
  }

  private async openViewer(request: OpenViewerRequest): Promise<{
    token: string
    width: number
    height: number
    rowBytes: number
  }> {
    const handle = await open(request.filePath, 'r')
    const meta = await readPngMeta(handle)
    // Validate the full chunk table up-front so a corrupt file fails loudly
    // before the viewer renders anything.
    await readPngChunkIndex(handle)
    const token = createToken()
    this.viewers.set(token, { filePath: request.filePath, handle, meta })
    return { token, width: meta.width, height: meta.height, rowBytes: meta.rowBytes }
  }

  private async readRegion(request: RegionRequest): Promise<{
    startRow: number
    height: number
    width: number
    /** Base64 RGBA bytes for the requested window. */
    rgbaBase64: string
  }> {
    const entry = this.viewers.get(request.token)
    if (!entry) throw new Error(`Unknown PNG viewer token: ${request.token}`)
    const region = await readPngRegion(entry.handle, entry.meta, request.startRow, request.rowCount)
    return {
      startRow: region.startRow,
      height: region.height,
      width: region.width,
      rgbaBase64: region.data.toString('base64'),
    }
  }

  private async closeViewer(token: string): Promise<{ ok: boolean }> {
    const entry = this.viewers.get(token)
    if (entry) {
      await entry.handle.close().catch(() => undefined)
      this.viewers.delete(token)
    }
    return { ok: true }
  }

  /**
   * Re-save the currently viewed PNG. Because the viewer holds the original
   * complete file, "save again" is a byte-level copy of that exact file, so the
   * result is guaranteed to be the same complete image rather than a
   * re-rendered or re-compressed approximation.
   */
  private async saveCopy(token: string): Promise<{ ok: boolean; canceled?: boolean; filePath?: string }> {
    const entry = this.viewers.get(token)
    if (!entry) throw new Error(`Unknown PNG viewer token: ${token}`)
    const selected = await dialog.showSaveDialog({
      defaultPath: entry.filePath,
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    })
    if (selected.canceled || !selected.filePath) return { ok: false, canceled: true }
    const tempSink = new AtomicFileSink({ destinationPath: selected.filePath })
    const source = await open(entry.filePath, 'r')
    try {
      const stat = await source.stat()
      const buffer = Buffer.allocUnsafe(Math.min(stat.size, 1024 * 1024))
      let position = 0
      while (position < stat.size) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) break
        await tempSink.write(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      await tempSink.close()
      return { ok: true, filePath: selected.filePath }
    } catch (error) {
      await tempSink.discard().catch(() => undefined)
      throw error
    } finally {
      await source.close()
    }
  }

  async dispose(): Promise<void> {
    for (const job of this.jobs.values()) job.controller.abort()
    this.jobs.clear()
    for (const entry of this.viewers.values()) {
      await entry.handle.close().catch(() => undefined)
    }
    this.viewers.clear()
  }
}

function createToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
