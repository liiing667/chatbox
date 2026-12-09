import { app, BrowserWindow, type NativeImage } from 'electron'
import path from 'node:path'
import type { CaptureSurface, CaptureSurfaceFactory, CapturedStrip, OpenExportRequest } from './types'

/**
 * Name of the renderer-side export bridge. The static export document installs
 * it on `window` with `ready`, `measure`, and `scrollTo` members. Main-process
 * code always reaches it through `executeJavaScript`, because that API returns
 * serialized values rather than a live remote object.
 */
const BRIDGE = 'chatboxConversationExport'

/** Upper bound for waiting on the export document's initial readiness. */
const READY_TIMEOUT_MS = 30000

/**
 * Safety cap for waiting on one offscreen paint after a scroll. The export
 * document force-loads its images up-front, so a fresh frame normally arrives
 * within a frame or two; this only guards against a stalled compositor.
 */
const PAINT_TIMEOUT_MS = 2000

function rendererEntry(): { devUrl?: string; file: string } {
  return {
    devUrl: process.env['ELECTRON_RENDERER_URL'],
    file: path.join(__dirname, '../renderer/index.html'),
  }
}

export class ElectronCaptureSurfaceFactory implements CaptureSurfaceFactory {
  async openExportSurface(request: OpenExportRequest): Promise<CaptureSurface> {
    const window = new BrowserWindow({
      show: false,
      width: request.width,
      height: request.viewportHeight,
      // A scratch renderer that never steals focus or appears in the taskbar,
      // so the active conversation stays fully operable during export.
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        // Offscreen rendering keeps the work off the visible window's GPU
        // compositor path and lets us read frames via the 'paint' event.
        offscreen: true,
        // A fixed scale factor of 1 enforces the 1 CSS px -> 1 image pixel
        // mapping regardless of the host display's DPI.
        deviceScaleFactor: 1,
        spellcheck: false,
        preload: app.isPackaged
          ? path.join(__dirname, '../preload/index.js')
          : path.join(__dirname, '../../out/preload/index.js'),
      },
    })
    window.setContentSize(request.width, request.viewportHeight)

    const hash = `#/conversation-export/${encodeURIComponent(request.sessionId)}?width=${request.width}`
    const entry = rendererEntry()
    if (entry.devUrl) {
      await window.loadURL(`${entry.devUrl}${hash}`)
    } else {
      await window.loadFile(entry.file, { hash: hash.slice(1) })
    }

    await waitForBridgeReady(window)
    return new ElectronCaptureSurface(window, request)
  }
}

async function waitForBridgeReady(window: BrowserWindow): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const exists = await window.webContents
      .executeJavaScript(`Boolean(window['${BRIDGE}'])`)
      .catch(() => false)
    if (exists) {
      // executeJavaScript awaits the returned thenable, so this resolves once
      // the document has loaded images and declared itself capture-ready.
      await window.webContents.executeJavaScript(`window['${BRIDGE}'].ready`)
      return
    }
    await delay(100)
  }
  throw new Error('Conversation export document failed to initialize its bridge')
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class ElectronCaptureSurface implements CaptureSurface {
  constructor(
    private readonly window: BrowserWindow,
    private readonly request: OpenExportRequest
  ) {}

  async measureDocument(): Promise<{ width: number; height: number }> {
    const size = (await this.window.webContents.executeJavaScript(
      `window['${BRIDGE}'].measure()`
    )) as { width: number; height: number }
    if (size.width !== this.request.width) {
      throw new Error(`Export document width ${size.width} != ${this.request.width}`)
    }
    return size
  }

  async scrollTo(scrollTop: number): Promise<void> {
    await this.window.webContents.executeJavaScript(`window['${BRIDGE}'].scrollTo(${Math.round(scrollTop)})`)
    await this.waitForPaint()
  }

  async captureViewport(): Promise<CapturedStrip> {
    const image: NativeImage = await this.window.webContents.capturePage()
    const bitmap = image.toBitmap()
    const size = image.getSize()
    return { bitmap, width: size.width, height: size.height }
  }

  async destroy(): Promise<void> {
    if (!this.window.isDestroyed()) this.window.destroy()
  }

  /**
   * Resolve on the next offscreen paint, or after a short timeout. Offscreen
   * windows emit 'paint' with the freshly composited frame after every
   * invalidate/scroll, which is the signal that capturePage will read current
   * pixels rather than the previous scroll position.
   */
  private waitForPaint(): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        this.window.webContents.off('paint', onPaint)
        clearTimeout(timer)
        resolve()
      }
      const onPaint = () => finish()
      const timer = setTimeout(finish, PAINT_TIMEOUT_MS)
      this.window.webContents.on('paint', onPaint)
      this.window.webContents.invalidate()
    })
  }
}
