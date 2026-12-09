/**
 * Ports for the conversation PNG export pipeline.
 *
 * The capture surface (Electron `WebContents.capturePage`) and the file system
 * sit behind interfaces so the orchestration logic is fully unit-testable
 * without a display server or a real Electron binary.
 */

/** One captured horizontal strip of the rendered conversation, in BGRA order. */
export interface CapturedStrip {
  /** Tightly packed BGRA bytes as returned by Electron's `NativeImage.toBitmap()`. */
  bitmap: Buffer
  width: number
  height: number
}

/** Minimal surface the capture driver needs from a hidden renderer window. */
export interface CaptureSurface {
  /**
   * Scroll the rendered document so that CSS pixel `scrollTop` is at the top
   * of the viewport, then resolve once layout and image decoding have settled.
   */
  scrollTo(scrollTop: number): Promise<void>
  /** Capture the current viewport rectangle as raw BGRA pixels. */
  captureViewport(): Promise<CapturedStrip>
  /** Total document size in CSS pixels (1 CSS px maps to 1 image pixel). */
  measureDocument(): Promise<{ width: number; height: number }>
  /** Tear down the hidden window and free its renderer/GPU resources. */
  destroy(): Promise<void>
}

export interface CaptureSurfaceFactory {
  /**
   * Open a hidden, fixed-width renderer showing the static export document for
   * one conversation. The surface owns its own offscreen BrowserWindow.
   */
  openExportSurface(request: OpenExportRequest): Promise<CaptureSurface>
}

export interface OpenExportRequest {
  sessionId: string
  /** Fixed document/viewport width in CSS pixels, e.g. 1200. */
  width: number
  /** Viewport height in CSS pixels; drives per-tile capture granularity. */
  viewportHeight: number
}

/** Sequential byte sink used by the encoder to stream the final PNG. */
export interface ByteSink {
  write(bytes: Buffer): Promise<void>
  close(): Promise<void>
}

export interface ExportProgress {
  /** Rows committed to the PNG so far. */
  rowsEncoded: number
  /** Total rows in the target image. */
  totalRows: number
}

export interface ExportConversationOptions {
  sessionId: string
  width: number
  viewportHeight?: number
  onProgress?: (progress: ExportProgress) => void
  signal?: AbortSignal
}

export interface ExportConversationResult {
  width: number
  height: number
  bytes: number
}
