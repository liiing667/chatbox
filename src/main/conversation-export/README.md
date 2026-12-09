# Conversation → full-length PNG export

This package implements exporting an entire desktop conversation as one complete
PNG, an in-app streaming viewer, and byte-identical re-saving. It is designed
around hard memory and latency budgets for documents as tall as 100,000 CSS
px at a fixed width of 1,200 px (1 CSS px = 1 image px).

## Why a naive `capturePage` / canvas approach fails

* A 1,200 × 100,000 RGBA raster is ~458 MiB, which alone exceeds the 256 MiB
  added-memory budget and exceeds Chromium's maximum canvas/bitmap dimensions.
* Holding the whole DOM and raster blocks the main window and risks truncated
  or blank output.

The pipeline therefore never materializes the full image.

## Pipeline

1. **Headless render surface** (`electron-capture-surface.ts`)
   A hidden, offscreen `BrowserWindow` (its own renderer process) loads the
   static, non-virtualized route `/conversation-export/:sessionId` at a fixed
   1,200 px width and `deviceScaleFactor: 1`. The active conversation window is
   never shown, focused, or blocked.
2. **Tile capture** (`export-orchestrator.ts`, `tile-math.ts`)
   The document is split into viewport-sized tiles (default 2,048 rows). For
   each tile we scroll, wait for an offscreen paint, `capturePage()` the
   viewport, crop the final tile, and convert BGRA → RGBA. Only one tile bitmap
   is live at a time.
3. **Streaming PNG encode** (`png-stream-encoder.ts`, `png-chunks.ts`)
   Tiles are fed into a streaming encoder that writes scanlines with PNG filter
   type 0 and emits independent zlib member streams (~4 MiB raw blocks) inside
   capped IDAT chunks. An ancillary `cbLz` chunk records each member's
   compressed length so the reader can slice members exactly. Heap stays flat
   regardless of image height.
4. **Atomic publish** (`atomic-file-sink.ts`)
   Bytes go to a hidden temp file and are renamed to the destination only after
   the full PNG finishes. Aborts/errors discard the temp file, so an existing
   destination is never overwritten and a half image is never published.
5. **Streaming viewer** (`routes/conversation-png-viewer`, `png-reader.ts`)
   The viewer opens the PNG metadata and fetches only the row windows near the
   scroll position via IPC. The main process inflates members on demand and
   returns small RGBA tiles; off-screen tiles are evicted, so the renderer
   never holds the full raster. Re-save copies the original file byte-for-byte,
   guaranteeing the same complete image.

## Fidelity

* **Ordering** — the export route decodes the session tree and renders the
  active path, matching on-screen message order across forks/threads.
* **Code / formulas / tables** — rendered by the shared `Markdown` component
  (shiki highlighting, KaTeX math, GFM tables), forced to a light color scheme
  for guaranteed contrast on the white export background.
* **Transparency** — color type 6 RGBA throughout; alpha is preserved (covered
  by an explicit semi-transparent-pixel round-trip test).
* **No shrink-to-fit** — width is fixed at 1:1 pixels; text is never scaled
  down. Long content grows vertically, never clipped.

## Budgets (measured by `export-performance.test.ts`)

* 1,200 × 100,000 synthetic export: ~0.9–1.3 s encode/IO in CI (well under the
  15 s budget; real capture adds per-tile paint time but no extra large buffers).
* Live RGBA memory is one ~9.4 MiB tile plus small zlib/IDAT buffers; the
  measured heap delta is well under 100 MiB and the full 458 MiB raster is
  never allocated.
* Work runs in a separate offscreen renderer + async main-process chunks, so
  the active window keeps processing input; deflate blocks yield between tiles.

## Failure semantics

* Save-dialog cancel → no file, no error surfaced as failure.
* Abort or any encoding/capture error → temp file deleted, destination
  untouched, the run is reported as canceled/failed (never a partial PNG).
* Empty document → explicit error, no PNG written; short conversations use a
  single tile and remain fully supported.

## Tests

Run the headless suite (no Electron binary or display required):

```sh
node node_modules/vitest/vitest.mjs run --config vitest.png.config.ts
```

The Electron capture surface is behind the `CaptureSurfaceFactory` port and is
exercised through a scripted in-memory fake in the orchestrator/service tests.
