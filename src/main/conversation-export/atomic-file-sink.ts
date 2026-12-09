import { rename, rm, open, type FileHandle } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import type { ByteSink } from './types'

export interface AtomicFileSinkOptions {
  /** Final destination path. An existing file at this path is never replaced on failure. */
  destinationPath: string
  /** Directory for the in-progress temp file; defaults to the destination's directory. */
  tempDirectory?: string
}

/**
 * Byte sink that writes to a hidden temp file and only publishes the result
 * with an atomic rename once the full PNG has been streamed successfully.
 *
 * Failure semantics required by the export feature:
 *  - a crash/abort/encoding error leaves the destination untouched;
 *  - the temp file is removed on abort or error;
 *  - a half-written temp file is never observable at the destination path.
 */
export class AtomicFileSink implements ByteSink {
  private readonly tempPath: string
  private handle: FileHandle | null = null
  private committed = false
  private closed = false

  constructor(private readonly options: AtomicFileSinkOptions) {
    const tempDirectory = options.tempDirectory ?? dirname(options.destinationPath)
    // Unique, non-colliding name; dot-prefix keeps it out of normal listings.
    this.tempPath = join(tempDirectory, `.${basename(options.destinationPath)}.${process.pid}.${randomSuffix()}.tmp`)
  }

  async write(bytes: Buffer): Promise<void> {
    if (this.closed) throw new Error('Cannot write to a closed atomic sink')
    if (!this.handle) {
      // 'wx' fails rather than following/replacing an unexpected temp collision.
      this.handle = await open(this.tempPath, 'wx')
    }
    await this.handle.write(bytes)
  }

  /**
   * Close the temp file and atomically move it to the destination. Only a
   * successful commit makes the PNG visible; rename is atomic on the same
   * filesystem, which is why the temp file defaults to the destination dir.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.handle) {
      await this.handle.close()
      this.handle = null
    }
    if (!this.committed) {
      await rename(this.tempPath, this.options.destinationPath)
      this.committed = true
    }
  }

  /** Discard the temp file. Safe to call after a failed or aborted export. */
  async discard(): Promise<void> {
    if (this.closed && this.committed) return
    if (this.handle) {
      await this.handle.close().catch(() => undefined)
      this.handle = null
    }
    this.closed = true
    await rm(this.tempPath, { force: true })
  }
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 10)
}
