import { lstat, realpath, stat, readFile } from "fs/promises"
import path from "path"
import { glob } from "glob"
import {
  generateNormalizedAbsolutePath,
  generateRelativeFilePath,
  generateRelativeIgnorePath,
} from "../shared/get-relative-path"
import { scannerExtensions } from "../shared/supported-extensions"
import type {
  CodeBlock,
  ICodeParser,
  IEmbedder,
  IVectorStore,
  IDirectoryScanner,
  ScanDirectoryOptions,
} from "../interfaces"
import { createHash } from "crypto"
import { v5 as uuidv5 } from "uuid"
import pLimit from "p-limit"
import { Mutex } from "async-mutex"
import { CacheManager } from "../cache-manager"
import {
  QDRANT_CODE_BLOCK_NAMESPACE,
  MAX_FILE_SIZE_BYTES,
  BATCH_SEGMENT_THRESHOLD,
  DEFAULT_SCANNER_MAX_BATCH_RETRIES,
  INITIAL_RETRY_DELAY_MS,
  PARSING_CONCURRENCY,
  BATCH_PROCESSING_CONCURRENCY,
  MAX_PENDING_BATCHES,
} from "../constants"
import { FileIgnore } from "../../file/ignore"
import { Log } from "../../util/log"
import { sanitizeErrorMessage } from "../shared/validation-helpers"
import { EmbeddingProblem } from "../shared/embedding-problem"
import type { IndexingTelemetryMeta, IndexingTelemetryMode, IndexingTelemetryReporter } from "../interfaces/telemetry"
import type { IgnoreMatcher } from "../shared/load-ignore"
import { isBinary } from "../shared/is-binary"
import { withFsRetry } from "../shared/fs-retry"
import { ScanScheduler, type ScanTicket } from "../shared/worker-scheduler"

const log = Log.create({ service: "indexing-scanner" })

export class DirectoryScanner implements IDirectoryScanner {
  private _cancelled = false
  private _ticket: ScanTicket | undefined
  private batchSegmentThreshold: number
  private maxBatchRetries: number
  private batchConcurrency: number
  private readonly extensions: ReadonlySet<string>

  constructor(
    private readonly embedder: IEmbedder,
    private readonly vectorStore: IVectorStore,
    private readonly codeParser: ICodeParser,
    private readonly cacheManager: CacheManager,
    private readonly ignoreInstance: IgnoreMatcher,
    batchSegmentThreshold?: number,
    maxBatchRetries?: number,
    private readonly onTelemetry?: IndexingTelemetryReporter,
    private readonly telemetryMeta?: IndexingTelemetryMeta,
    extensions: readonly string[] = scannerExtensions,
    batchConcurrency?: number,
  ) {
    this.batchSegmentThreshold = batchSegmentThreshold ?? BATCH_SEGMENT_THRESHOLD
    this.maxBatchRetries = maxBatchRetries ?? DEFAULT_SCANNER_MAX_BATCH_RETRIES
    this.batchConcurrency =
      typeof batchConcurrency === "number" && Number.isFinite(batchConcurrency) && batchConcurrency >= 1
        ? Math.round(batchConcurrency)
        : BATCH_PROCESSING_CONCURRENCY
    this.extensions = new Set(extensions)
  }

  private emitFileCount(mode: IndexingTelemetryMode, discovered: number, candidate: number): void {
    if (!this.onTelemetry || !this.telemetryMeta) {
      return
    }
    this.onTelemetry({
      ...this.telemetryMeta,
      type: "file_count",
      source: "scan",
      mode,
      discovered,
      candidate,
    })
  }

  private emitRetry(mode: IndexingTelemetryMode, attempt: number, batchSize: number, err: unknown): void {
    if (!this.onTelemetry || !this.telemetryMeta) {
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    this.onTelemetry({
      ...this.telemetryMeta,
      type: "batch_retry",
      source: "scan",
      mode,
      attempt,
      maxRetries: this.maxBatchRetries,
      batchSize,
      error: sanitizeErrorMessage(msg),
    })
  }

  private emitError(mode: IndexingTelemetryMode, location: string, err: unknown, retryCount?: number): void {
    if (!this.onTelemetry || !this.telemetryMeta) {
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    this.onTelemetry({
      ...this.telemetryMeta,
      type: "error",
      source: "scan",
      mode,
      location,
      error: sanitizeErrorMessage(msg),
      retryCount,
      maxRetries: this.maxBatchRetries,
    })
  }

  /**
   * Request cooperative cancellation of any in-flight scanning work.
   * The scanDirectory and batch operations periodically check this flag
   * and will exit as soon as practical.
   */
  public cancel(): void {
    this._cancelled = true
    this._ticket?.cancel()
  }

  public get isCancelled(): boolean {
    return this._cancelled
  }

  /**
   * Updates the batch segment threshold
   * @param newThreshold New batch segment threshold value
   */
  public updateBatchSegmentThreshold(newThreshold: number): void {
    this.batchSegmentThreshold = newThreshold
  }

  public updateBatchConcurrency(newConcurrency: number): void {
    if (Number.isFinite(newConcurrency) && newConcurrency >= 1) {
      this.batchConcurrency = Math.round(newConcurrency)
    }
  }

  /**
   * Recursively scans a directory for code blocks in supported files.
   * @param directoryPath The directory to scan
   * @param onError Optional error handler callback
   * @param onBlocksIndexed Optional callback when blocks are indexed
   * @param onFileParsed Optional callback when a file is parsed
   * @returns Promise with processing stats and total block count
   */
  public async scanDirectory(
    directory: string,
    onError?: (error: Error) => void,
    onFilesIndexed?: (indexedCount: number) => void,
    onFileParsed?: () => void,
    mode: IndexingTelemetryMode = "full",
    options?: ScanDirectoryOptions,
  ): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
    // reset cooperative cancel flag on new full scan
    this._cancelled = false

    // Only a few folders may scan at once across the whole worker; the rest wait here.
    const ticket = ScanScheduler.acquireScan(directory, options?.onQueued)
    this._ticket = ticket
    const release = await ticket.ready
    if (this._ticket === ticket) this._ticket = undefined
    if (!release) {
      return { stats: { processed: 0, skipped: 0 }, totalBlockCount: 0 }
    }
    try {
      return await this.scanDirectoryNow(directory, onError, onFilesIndexed, onFileParsed, mode, options)
    } finally {
      release()
    }
  }

  private async scanDirectoryNow(
    directory: string,
    onError?: (error: Error) => void,
    onFilesIndexed?: (indexedCount: number) => void,
    onFileParsed?: () => void,
    mode: IndexingTelemetryMode = "full",
    options?: ScanDirectoryOptions,
  ): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
    // cancel() may have been called while this scan was queued
    if (this._cancelled) {
      return { stats: { processed: 0, skipped: 0 }, totalBlockCount: 0 }
    }
    const resuming = options?.resume === true
    const skipDeleteOnFirstAttempt = options?.fresh === true || resuming

    const directoryPath = directory
    // Use the directory path directly as the workspace root
    const scanWorkspace = directoryPath
    const realWorkspace = await realpath(scanWorkspace).catch(() => path.resolve(scanWorkspace))
    log.info("starting directory scan", { workspacePath: scanWorkspace })

    // Get all files recursively, filtering out ignored directories via glob
    const allPaths = await withFsRetry(() =>
      glob("**/*", {
        cwd: directoryPath,
        absolute: true,
        nodir: true,
        dot: false,
        follow: false,
        ignore: FileIgnore.globs(),
        // Keep ignore matching case-sensitive on every platform. FileIgnore.match()
        // compares path segments exactly, so the macOS/Windows nocase default would
        // prune valid sources (e.g. src/Build/Main.ts) that match() keeps.
        nocase: false,
        maxDepth: Infinity,
      }),
    )

    // Filter by supported extensions, ignore patterns, and excluded directories
    const supportedPaths = allPaths.filter((filePath) => {
      const ext = path.extname(filePath).toLowerCase()
      const relativeFilePath = generateRelativeIgnorePath(filePath, scanWorkspace)
      if (!relativeFilePath) {
        return false
      }

      // Check if file is in an ignored directory using FileIgnore
      if (FileIgnore.match(relativeFilePath)) {
        return false
      }

      return this.extensions.has(ext) && !this.ignoreInstance.ignores(relativeFilePath)
    })
    log.info("discovered candidate files for indexing", {
      workspacePath: scanWorkspace,
      discoveredFiles: allPaths.length,
      supportedFiles: supportedPaths.length,
    })
    this.emitFileCount(mode, allPaths.length, supportedPaths.length)

    // On resumed scans, batch-delete any partial-file orphan chunks up front when the vector
    // store can enumerate indexed file paths, avoiding one delete commit per uncached file.
    let resumeOrphansCleared = false
    if (resuming && this.vectorStore?.getIndexedFilePaths) {
      try {
        const indexedPaths = await this.vectorStore.getIndexedFilePaths()
        const orphanFiles = supportedPaths.filter((fp) => {
          if (this.cacheManager.getHash(fp)) return false
          const normalizedAbs = generateNormalizedAbsolutePath(fp, scanWorkspace)
          const rel = path.normalize(generateRelativeFilePath(normalizedAbs, scanWorkspace))
          return indexedPaths.has(rel)
        })
        const CHUNK_SIZE = 200
        for (let i = 0; i < orphanFiles.length; i += CHUNK_SIZE) {
          if (this._cancelled) break
          await this.vectorStore.deletePointsByMultipleFilePaths(orphanFiles.slice(i, i + CHUNK_SIZE))
        }
        resumeOrphansCleared = true
      } catch (err) {
        log.warn("failed to pre-sweep partial resume orphans; falling back to per-file cleanup", {
          workspacePath: scanWorkspace,
          err,
        })
      }
    }

    // Initialize tracking variables
    const processedFiles = new Set<string>()
    let processedCount = 0
    let skippedCount = 0

    // Initialize parallel processing tools
    const parseLimiter = pLimit(PARSING_CONCURRENCY) // Concurrency for file parsing
    const batchLimiter = pLimit(this.batchConcurrency) // Concurrency for batch processing
    const maxPendingBatches = Math.max(MAX_PENDING_BATCHES, this.batchConcurrency * 2)
    const mutex = new Mutex()

    // Shared batch accumulators (protected by mutex)
    let currentBatchBlocks: CodeBlock[] = []
    let currentBatchTexts: string[] = []
    let currentBatchFileInfos: { filePath: string; fileHash: string; isNew: boolean }[] = []
    const currentBatchFiles = new Set<string>()
    type FileProgress = {
      fileHash: string
      remainingBatches: number
      parsingDone: boolean
      failed: boolean
    }
    const fileProgress = new Map<string, FileProgress>()
    const activeBatchPromises = new Set<Promise<void>>()
    let pendingBatchCount = 0

    // Initialize block counter
    let totalBlockCount = 0

    const finalizeBatchFiles = async (batchFiles: string[], succeeded: boolean): Promise<void> => {
      let completedFiles = 0
      const release = await mutex.acquire()
      try {
        for (const fp of batchFiles) {
          const entry = fileProgress.get(fp)
          if (!entry) continue
          entry.remainingBatches -= 1
          if (!succeeded) entry.failed = true
          if (entry.parsingDone && entry.remainingBatches === 0) {
            fileProgress.delete(fp)
            if (!entry.failed) {
              this.cacheManager.updateHash(fp, entry.fileHash)
              completedFiles += 1
            }
          }
        }
      } finally {
        release()
      }
      if (completedFiles > 0) {
        onFilesIndexed?.(completedFiles)
      }
    }

    const queueBatch = async (
      batchBlocks: CodeBlock[],
      batchTexts: string[],
      batchFileInfos: { filePath: string; fileHash: string; isNew: boolean }[],
      batchFiles: string[],
    ): Promise<void> => {
      while (!this._cancelled) {
        const release = await mutex.acquire()
        let wait: Promise<void> | null = null

        try {
          if (pendingBatchCount < maxPendingBatches) {
            pendingBatchCount++

            const batchPromise = batchLimiter(async () => {
              const succeeded = await this.processBatch(
                batchBlocks,
                batchTexts,
                batchFileInfos,
                scanWorkspace,
                mode,
                skipDeleteOnFirstAttempt,
                onError,
              )
              await finalizeBatchFiles(batchFiles, succeeded)
            })
            activeBatchPromises.add(batchPromise)

            // Clean up completed promises to prevent memory accumulation
            batchPromise.finally(() => {
              activeBatchPromises.delete(batchPromise)
              pendingBatchCount--
            })

            return
          }

          wait = activeBatchPromises.size > 0 ? Promise.race(activeBatchPromises) : Promise.resolve()
        } finally {
          release()
        }

        await wait
      }
    }

    // Process all files in parallel with concurrency control
    const parsePromises = supportedPaths.map((filePath) =>
      parseLimiter(() => ScanScheduler.parse(async () => {
        // Early exit if cancellation requested
        if (this._cancelled) {
          return
        }

        try {
          // Reject symlinks escaping the workspace root before reading file content
          const lstats = await withFsRetry(() => lstat(filePath))
          if (this._cancelled) {
            return
          }
          let stats = lstats
          if (lstats.isSymbolicLink()) {
            const realTarget = await withFsRetry(() => realpath(filePath))
            const contained = path.relative(realWorkspace, realTarget)
            if (
              !contained ||
              contained === ".." ||
              contained.startsWith(`..${path.sep}`) ||
              path.isAbsolute(contained)
            ) {
              skippedCount++
              return
            }
            stats = await withFsRetry(() => stat(realTarget))
          }
          if (!stats.isFile()) {
            skippedCount++
            return
          }
          if (this._cancelled) {
            return
          }

          if (stats.size > MAX_FILE_SIZE_BYTES) {
            skippedCount++ // Skip large files
            return
          }

          // Read file content using fs/promises
          const bytes = await withFsRetry(() => readFile(filePath))
          if (isBinary(bytes)) {
            skippedCount++
            return
          }
          const content = bytes.toString("utf-8")

          if (this._cancelled) {
            return
          }

          // Calculate current hash
          const currentFileHash = createHash("sha256").update(content).digest("hex")
          processedFiles.add(filePath)

          // Check against cache
          const cachedFileHash = this.cacheManager.getHash(filePath)
          const isNewFile = !cachedFileHash
          if (cachedFileHash === currentFileHash) {
            // File is unchanged
            skippedCount++
            return
          }

          // File is new or changed - parse it using the injected parser function
          const blocks = await this.codeParser.parseFile(filePath, { content, fileHash: currentFileHash })

          if (this._cancelled) {
            return
          }

          const fileBlockCount = blocks.length
          onFileParsed?.()
          processedCount++

          if ((!isNewFile || (resuming && !resumeOrphansCleared)) && this.vectorStore) {
            await this.vectorStore.deletePointsByMultipleFilePaths([filePath])
          }

          const validBlocks = blocks.filter((block) => block.content.trim().length > 0)

          // Process embeddings if configured
          if (this.embedder && this.vectorStore && validBlocks.length > 0) {
            // Track per-file batch completion so completed files checkpoint immediately
            // even if a later file fails or the scan is cancelled.
            const initRelease = await mutex.acquire()
            try {
              fileProgress.set(filePath, {
                fileHash: currentFileHash,
                remainingBatches: 0,
                parsingDone: false,
                failed: false,
              })
            } finally {
              initRelease()
            }

            let addedBlocksFromFile = false
            let queued = false
            const info = {
              filePath,
              fileHash: currentFileHash,
              isNew: true,
            }
            for (const block of validBlocks) {
              if (this._cancelled) break
              const trimmedContent = block.content.trim()
              const nextBatch = await (async () => {
                const release = await mutex.acquire()
                try {
                  if (this._cancelled) {
                    // Abort adding more items if cancelled
                    return null
                  }

                  currentBatchBlocks.push(block)
                  currentBatchTexts.push(trimmedContent)
                  addedBlocksFromFile = true
                  if (!currentBatchFiles.has(filePath)) {
                    currentBatchFiles.add(filePath)
                    const progress = fileProgress.get(filePath)
                    if (progress) progress.remainingBatches += 1
                  }

                  // Check if batch threshold is met
                  if (currentBatchBlocks.length < this.batchSegmentThreshold) {
                    return null
                  }

                  // Copy current batch data and clear accumulators
                  const batchBlocks = [...currentBatchBlocks]
                  const batchTexts = [...currentBatchTexts]
                  // RATIONALE: Include the current file metadata before the flush snapshot
                  // so threshold-triggered batches still run delete updates for this file.
                  const batchFileInfos = queued ? [...currentBatchFileInfos] : [...currentBatchFileInfos, info]
                  const batchFiles = [...currentBatchFiles]
                  queued = true
                  currentBatchBlocks = []
                  currentBatchTexts = []
                  currentBatchFileInfos = []
                  currentBatchFiles.clear()

                  return {
                    batchBlocks,
                    batchTexts,
                    batchFileInfos,
                    batchFiles,
                  }
                } finally {
                  release()
                }
              })()

              if (!nextBatch) {
                continue
              }

              await queueBatch(
                nextBatch.batchBlocks,
                nextBatch.batchTexts,
                nextBatch.batchFileInfos,
                nextBatch.batchFiles,
              )
            }

            // Mark parsing complete for this file; checkpoint immediately if all of its batches already settled.
            if (addedBlocksFromFile && !this._cancelled) {
              let completedNow = false
              const release = await mutex.acquire()
              try {
                totalBlockCount += fileBlockCount
                if (!queued) {
                  currentBatchFileInfos.push(info)
                  queued = true
                }
                const entry = fileProgress.get(filePath)
                if (entry) {
                  entry.parsingDone = true
                  if (entry.remainingBatches === 0) {
                    fileProgress.delete(filePath)
                    if (!entry.failed) {
                      this.cacheManager.updateHash(filePath, entry.fileHash)
                      completedNow = true
                    }
                  }
                }
              } finally {
                release()
              }
              if (completedNow) {
                onFilesIndexed?.(1)
              }
            }
          } else {
            // Only update hash if not being processed in a batch
            this.cacheManager.updateHash(filePath, currentFileHash)
          }
        } catch (error) {
          log.error(`Error processing file ${filePath} in workspace ${scanWorkspace}`, {
            error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
            stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
            location: "scanDirectory:processFile",
          })
          if (onError) {
            onError(
              error instanceof Error
                ? new Error(`${error.message} (Workspace: ${scanWorkspace}, File: ${filePath})`)
                : new Error(`Unknown error processing file ${filePath} (Workspace: ${scanWorkspace})`),
            )
          }
        }
      })),
    )

    // Wait for all parsing to complete
    await Promise.all(parsePromises)
    log.info("finished parsing scan candidates", {
      workspacePath: scanWorkspace,
      processedCount,
      skippedCount,
      pendingBatches: pendingBatchCount,
      cancelled: this._cancelled,
    })

    // Process any remaining items in batch
    const finalBatch = await (async () => {
      const release = await mutex.acquire()
      try {
        if (this._cancelled || currentBatchBlocks.length === 0) {
          return null
        }

        // Copy current batch data and clear accumulators
        const batchBlocks = [...currentBatchBlocks]
        const batchTexts = [...currentBatchTexts]
        const batchFileInfos = [...currentBatchFileInfos]
        const batchFiles = [...currentBatchFiles]
        currentBatchBlocks = []
        currentBatchTexts = []
        currentBatchFileInfos = []
        currentBatchFiles.clear()

        return {
          batchBlocks,
          batchTexts,
          batchFileInfos,
          batchFiles,
        }
      } finally {
        release()
      }
    })()

    if (finalBatch) {
      await queueBatch(
        finalBatch.batchBlocks,
        finalBatch.batchTexts,
        finalBatch.batchFileInfos,
        finalBatch.batchFiles,
      )
    }

    // Short-circuit if cancelled before handling deletions, draining in-flight batches and persisting checkpoints.
    if (this._cancelled) {
      await Promise.allSettled(activeBatchPromises)
      await this.cacheManager.flush?.()
      log.info("directory scan cancelled", {
        workspacePath: scanWorkspace,
        processedCount,
        skippedCount,
        totalBlockCount,
      })
      return {
        stats: {
          processed: processedCount,
          skipped: skippedCount,
        },
        totalBlockCount,
      }
    } else {
      await Promise.all(activeBatchPromises)
    }

    // Handle deleted files in batches via deletePointsByMultipleFilePaths
    const oldHashes = this.cacheManager.getAllHashes()
    const deletedFiles = Object.keys(oldHashes).filter((cachedFilePath) => !processedFiles.has(cachedFilePath))
    if (deletedFiles.length > 0 && this.vectorStore) {
      const DELETE_CHUNK_SIZE = 200
      for (let i = 0; i < deletedFiles.length; i += DELETE_CHUNK_SIZE) {
        const chunk = deletedFiles.slice(i, i + DELETE_CHUNK_SIZE)
        try {
          await this.vectorStore.deletePointsByMultipleFilePaths(chunk)
          for (const cachedFilePath of chunk) {
            this.cacheManager.deleteHash(cachedFilePath)
          }
        } catch (error: any) {
          const errorStatus = error?.status || error?.response?.status || error?.statusCode
          const errorMessage = error instanceof Error ? error.message : String(error)

          log.error(`Failed to delete points for ${chunk.length} removed file(s) in workspace ${scanWorkspace}`, {
            error: sanitizeErrorMessage(errorMessage),
            stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
            location: "scanDirectory:deleteRemovedFiles",
            errorStatus,
          })

          if (onError) {
            onError(
              error instanceof Error
                ? new Error(`${error.message} (Workspace: ${scanWorkspace}, Files: ${chunk.length})`)
                : new Error(`Unknown error deleting points for ${chunk.length} removed files (Workspace: ${scanWorkspace})`),
            )
          }
        }
      }
    }

    await this.cacheManager.flush?.()

    log.info("directory scan complete", {
      workspacePath: scanWorkspace,
      processedCount,
      skippedCount,
      totalBlockCount,
    })

    return {
      stats: {
        processed: processedCount,
        skipped: skippedCount,
      },
      totalBlockCount,
    }
  }

  private async processBatch(
    batchBlocks: CodeBlock[],
    batchTexts: string[],
    batchFileInfos: { filePath: string; fileHash: string; isNew: boolean }[],
    scanWorkspace: string,
    mode: IndexingTelemetryMode,
    skipDeleteOnFirstAttempt: boolean,
    onError?: (error: Error) => void,
  ): Promise<boolean> {
    // Respect cooperative cancellation
    if (this._cancelled || batchBlocks.length === 0) return false

    if (batchBlocks.length === 0) {
      log.debug("Skipping empty batch processing")
      return false
    }

    log.debug(`Starting to process batch of ${batchBlocks.length} blocks in workspace ${scanWorkspace}`)

    let attempts = 0
    let success = false
    let lastError: Error | null = null

    while (attempts < this.maxBatchRetries && !success) {
      attempts++

      if (this._cancelled) return false

      log.debug(`Processing batch attempt ${attempts}/${this.maxBatchRetries} for ${batchBlocks.length} blocks`)

      try {
        // --- Deletion Step ---
        log.debug("Starting deletion step for modified files")
        const uniqueFilePaths = [
          ...new Set(
            batchFileInfos
              .filter((info) => !info.isNew) // Only modified files (not new)
              .map((info) => info.filePath),
          ),
        ]
        log.debug(`Identified ${uniqueFilePaths.length} modified files to delete points for`)

        if (uniqueFilePaths.length > 0) {
          try {
            await this.vectorStore.deletePointsByMultipleFilePaths(uniqueFilePaths)
            log.debug(`Successfully deleted points for ${uniqueFilePaths.length} files`)
          } catch (deleteError: any) {
            const errorStatus = deleteError?.status || deleteError?.response?.status || deleteError?.statusCode
            const errorMessage = deleteError instanceof Error ? deleteError.message : String(deleteError)

            log.error(
              `Failed to delete points for ${uniqueFilePaths.length} files before upsert in workspace ${scanWorkspace}`,
              {
                error: sanitizeErrorMessage(errorMessage),
                stack: deleteError instanceof Error ? sanitizeErrorMessage(deleteError.stack || "") : undefined,
                location: "processBatch:deletePointsByMultipleFilePaths",
                fileCount: uniqueFilePaths.length,
                errorStatus,
              },
            )

            // Re-throw with workspace context
            throw new Error(
              `Failed to delete points for ${uniqueFilePaths.length} files. Workspace: ${scanWorkspace}. ${errorMessage}`,
              { cause: deleteError },
            )
          }
        }
        // --- End Deletion Step ---

        // Create embeddings for batch
        if (this._cancelled) return false

        log.debug(`Creating embeddings for ${batchTexts.length} texts`)

        const { embeddings } = await ScanScheduler.embed(() => this.embedder.createEmbeddings(batchTexts))
        log.debug(`Successfully created ${embeddings.length} embeddings`)

        // Prepare points for Qdrant
        log.debug("Preparing points for Qdrant upsert")
        const points = batchBlocks.map((block, index) => {
          const vector = embeddings[index]
          if (!vector) {
            throw new Error(`Missing embedding for block at index ${index}`)
          }

          const normalizedAbsolutePath = generateNormalizedAbsolutePath(block.file_path, scanWorkspace)

          // Use segmentHash for unique ID generation to handle multiple segments from same line
          const pointId = uuidv5(block.segmentHash, QDRANT_CODE_BLOCK_NAMESPACE)

          return {
            id: pointId,
            vector,
            payload: {
              filePath: generateRelativeFilePath(normalizedAbsolutePath, scanWorkspace),
              fileHash: block.fileHash,
              codeChunk: block.content,
              startLine: block.start_line,
              endLine: block.end_line,
              segmentHash: block.segmentHash,
            },
          }
        })
        log.debug(`Prepared ${points.length} points for Qdrant`)

        // Upsert points to vector store
        if (this._cancelled) return false

        log.debug("Starting vector store upsert")

        // On attempt 1, modified files were already deleted by filePath before queueing and new files
        // have no prior rows, so skip redundant per-ID pre-deletes when the batch has no un-deleted updates.
        const skipDelete = attempts === 1 && (skipDeleteOnFirstAttempt || uniqueFilePaths.length === 0)
        await this.vectorStore.upsertPoints(points, skipDelete ? { skipDelete: true } : undefined)
        log.debug("Completed vector store upsert")

        success = true
        log.debug(`Successfully processed batch of ${batchBlocks.length} blocks after ${attempts} attempt(s)`)
      } catch (error) {
        lastError = error as Error
        log.error(`Error processing batch (attempt ${attempts}) in workspace ${scanWorkspace}`, {
          error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
          stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
          location: "processBatch:retry",
          attemptNumber: attempts,
          batchSize: batchBlocks.length,
        })

        if (error instanceof EmbeddingProblem) break

        if (attempts < this.maxBatchRetries) {
          this.emitRetry(mode, attempts, batchBlocks.length, error)
          const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempts - 1)
          log.debug(`Retrying batch in ${delay}ms`)
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }
    }

    if (!success && lastError) {
      log.error(`Failed to process batch after ${attempts} attempts`)
      this.emitError(mode, "scanner:processBatch", lastError, attempts)
      if (onError) {
        // Preserve the original error message from embedders which now have detailed messages
        const errorMessage = lastError.message || "Unknown error"

        onError(
          lastError instanceof EmbeddingProblem
            ? lastError
            : new Error(`Failed to process batch after ${attempts} retries: ${errorMessage}`),
        )
      }
    }

    return success
  }
}
