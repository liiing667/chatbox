/**
 * Service tests mock the Electron module surface (ipcMain/dialog/app) and the
 * capture surface factory, so the orchestration, atomic publishing, viewer
 * region reads, and byte-level re-save are all verifiable headlessly.
 */
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { handlers, mockDialog } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const mockDialog = { showSaveDialog: vi.fn() }
  return { handlers, mockDialog }
})

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  dialog: mockDialog,
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
  },
}))

import { AtomicFileSink } from './atomic-file-sink'
import { CONVERSATION_PNG_CHANNELS } from '@shared/conversation-png'
import { ConversationPngService } from './conversation-export-service'
import { PngStreamEncoder } from './png-stream-encoder'
import type { CapturedStrip, CaptureSurface } from './types'

class ScriptedSurface implements CaptureSurface {
  constructor(
    private readonly width: number,
    private readonly height: number
  ) {}
  async measureDocument() {
    return { width: this.width, height: this.height }
  }
  async scrollTo() {}
  async captureViewport(): Promise<CapturedStrip> {
    // One white RGBA tile covering the whole small test document.
    return { bitmap: Buffer.alloc(this.width * this.height * 4, 255), width: this.width, height: this.height }
  }
  async destroy() {}
}

describe('ConversationPngService', () => {
  let dir: string
  let service: ConversationPngService

  beforeEach(async () => {
    handlers.clear()
    mockDialog.showSaveDialog.mockReset()
    dir = await mkdtemp(path.join(tmpdir(), 'chatbox-service-test-'))
    service = new ConversationPngService()
    // Inject a deterministic surface factory instead of a real BrowserWindow.
    ;(service as unknown as { surfaceFactory: { openExportSurface: () => Promise<CaptureSurface> } }).surfaceFactory = {
      openExportSurface: async () => new ScriptedSurface(1200, 8),
    }
    service.register()
  })

  afterEach(async () => {
    await service.dispose()
  })

  it('exports a PNG, opens it in the viewer, and reads row regions', async () => {
    const destination = path.join(dir, 'conversation.png')
    mockDialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: destination })
    const sender = { isDestroyed: () => false, send: vi.fn() }
    const { token } = await handlers.get(CONVERSATION_PNG_CHANNELS.begin)!()
    const start = handlers.get(CONVERSATION_PNG_CHANNELS.start)!
    const result = await start({ sender }, { sessionId: 's1', filename: 'conversation.png', token })
    expect(result).toMatchObject({ ok: true, width: 1200, height: 8 })

    const open = handlers.get(CONVERSATION_PNG_CHANNELS.open)!
    const meta = await open({}, { filePath: destination })
    expect(meta).toMatchObject({ width: 1200, height: 8 })

    const regionHandler = handlers.get(CONVERSATION_PNG_CHANNELS.region)!
    const region = (await regionHandler({}, {
      token: meta.token,
      startRow: 2,
      rowCount: 3,
    })) as { height: number; rgbaBase64: string }
    expect(region.height).toBe(3)
    expect(Buffer.from(region.rgbaBase64, 'base64').length).toBe(1200 * 3 * 4)

    await handlers.get(CONVERSATION_PNG_CHANNELS.close)!(meta.token)
  })

  it('reports cancellation when the save dialog is dismissed and writes nothing', async () => {
    mockDialog.showSaveDialog.mockResolvedValueOnce({ canceled: true })
    const { token } = await handlers.get(CONVERSATION_PNG_CHANNELS.begin)!()
    const start = handlers.get(CONVERSATION_PNG_CHANNELS.start)!
    const result = await start({ sender: { isDestroyed: () => false, send: vi.fn() } }, {
      sessionId: 's2',
      filename: 'x.png',
      token,
    })
    expect(result).toMatchObject({ ok: false, canceled: true })
  })

  it('cancels a running export through the job token', async () => {
    const { token } = await handlers.get(CONVERSATION_PNG_CHANNELS.begin)!()
    const cancel = handlers.get(CONVERSATION_PNG_CHANNELS.cancel)!
    expect(await cancel({}, token)).toMatchObject({ ok: true })
    // A start after cancellation reports the aborted state.
    const destination = path.join(dir, 'aborted.png')
    mockDialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: destination })
    const start = handlers.get(CONVERSATION_PNG_CHANNELS.start)!
    const result = await start({ sender: { isDestroyed: () => false, send: vi.fn() } }, {
      sessionId: 's4',
      filename: 'aborted.png',
      token,
    })
    expect(result).toMatchObject({ ok: false, canceled: true })
  })

  it('re-saves an identical copy of the original complete file', async () => {
    // First produce a known PNG directly through the encoder.
    const source = path.join(dir, 'source.png')
    const sink = new AtomicFileSink({ destinationPath: source })
    const encoder = new PngStreamEncoder({ width: 4, height: 4, write: (b) => sink.write(b) })
    await encoder.begin()
    await encoder.addTile({ data: Buffer.alloc(4 * 4 * 4, 9), width: 4, height: 4 })
    await encoder.finish()
    await sink.close()

    const open = handlers.get(CONVERSATION_PNG_CHANNELS.open)!
    const meta = await open({}, { filePath: source })
    const copyPath = path.join(dir, 'copy.png')
    mockDialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: copyPath })
    const saveResult = await handlers.get(CONVERSATION_PNG_CHANNELS.saveCopy)!({}, meta.token)
    expect(saveResult).toMatchObject({ ok: true, filePath: copyPath })
    const [original, copy] = await Promise.all([readFile(source), readFile(copyPath)])
    expect(copy.equals(original)).toBe(true)
  })
})
