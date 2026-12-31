import path from "path"
import type { CodeIndexConfigManager } from "./config-manager"
import { CodeIndexStateManager, type IndexingState } from "./state-manager"
import type { IFileWatcher, BatchProcessingSummary } from "./interfaces"
import type {
  IndexingTelemetryEvent,
  IndexingTelemetryMeta,
  IndexingTelemetryMode,
  IndexingTelemetryReporter,
  IndexingTelemetrySource,
  IndexingTelemetryTrigger,
} from "./interfaces/telemetry"
import type { IVectorStore } from "./interfaces/vector-store"
import { DirectoryScanner } from "./processors"
import type { CacheManager } from "./cache-manager"
import type { Disposable } from "./runtime"
import { Log } from "../util/log"
import { sanitizeErrorMessage } from "./shared/validation-helpers"
import { EmbeddingProblem } from "./shared/embedding-problem"
import { DEFAULT_VECTOR_STORE } from "./constants"
import type { WorktreeOverlay } from "./worktree-overlay"

const log = Log.create({ service: "indexing-orchestrator" })

export class CodeIndexOrchestrator {
  private _fileWatcherSubscriptions: Disposable[] = []
  private _isProcessing = false
  private _cancelRequested = false
  private _active?: Promise<void>
  private _partialFailurePending = false
  private _partialFailedFiles = 0
  private _partialFailureError?: string

  constructor(
    private readonly configManager: CodeIndexConfigManager,
    private readonly stateManager: CodeIndexStateManager,
    private readonly workspacePath: string,
    private readonly cacheManager: CacheManager,
    private readonly vectorStore: IVectorStore,
    private readonly scanner: DirectoryScanner,
    private readonly fileWatcher: IFileWatcher,
    private readonly onTelemetry?: IndexingTelemetryReporter,
    private readonly overlay?: WorktreeOverlay,
  ) {}

  private getTelemetryMeta(): IndexingTelemetryMeta {
    const cfg = this.configManager.getConfig()
    return {
      provider: cfg.embedderProvider,
      vectorStore: cfg.vectorStoreProvider ?? DEFAULT_VECTOR_STORE,
      modelId: cfg.modelId,
    }
  }

  private emitTelemetry(event: IndexingTelemetryEvent): void {
    this.onTelemetry?.(event)
  }

  private _partialMessage(failedFiles: number): string {
    return `Incomplete: ${failedFiles} file(s) failed to embed; partial index ready (rescan to retry)`
  }

  private async _markStorePartial(failedFiles: number, message?: string): Promise<void> {
    if (this.vectorStore.markIndexingPartial) {
      await this.vectorStore.markIndexingPartial({ failedFiles, message })
    } else {
      await this.vectorStore.markIndexingIncomplete()
    }
  }

  private emitError(
    location: string,
    err: unknown,
    source: IndexingTelemetrySource,
    trigger?: IndexingTelemetryTrigger,
    mode?: IndexingTelemetryMode,
  ): void {
    const msg = err instanceof Error ? err.message : String(err)
    this.emitTelemetry({
      ...this.getTelemetryMeta(),
      type: "error",
      source,
      location,
      trigger,
      mode,
      error: sanitizeErrorMessage(msg),
    })
  }

  public updateBatchSegmentThreshold(newThreshold: number): void {
    this.scanner.updateBatchSegmentThreshold(newThreshold)
    this.fileWatcher.updateBatchSegmentThreshold(newThreshold)
  }

  private async _startWatcher(): Promise<void> {
    if (!this.configManager.isFeatureConfigured) {
      throw new Error("Cannot start watcher: Service not configured.")
    }

    log.info("starting file watcher", { workspacePath: this.workspacePath })
    this.stateManager.setSystemState("Indexing", "Initializing file watcher...")

    try {
      this.fileWatcher.setCollecting(false)
      for (const sub of this._fileWatcherSubscriptions) sub.dispose()
      this._fileWatcherSubscriptions = []
      await this.fileWatcher.initialize()
      log.info("file watcher initialized", { workspacePath: this.workspacePath })

      this._fileWatcherSubscriptions = [
        this.fileWatcher.onDidStartBatchProcessing.on((paths) => {
          log.info("file watcher batch started", {
            workspacePath: this.workspacePath,
            filesInBatch: paths.length,
          })
          if (this._partialFailurePending) return
          if (this.stateManager.state !== "Indexing") {
            this.stateManager.setSystemState("Indexing", "Processing file changes...")
          }
        }),
        this.fileWatcher.onBatchProgressUpdate.on(({ processedInBatch, totalInBatch, currentFile }) => {
          if (this._partialFailurePending) {
            if (processedInBatch === totalInBatch) {
              log.info("file watcher batch completed while partial index pending", {
                workspacePath: this.workspacePath,
                totalInBatch,
              })
            }
            return
          }
          this.stateManager.reportFileQueueProgress(
            processedInBatch,
            totalInBatch,
            currentFile ? path.basename(currentFile) : undefined,
          )
          if (processedInBatch === totalInBatch) {
            log.info("file watcher batch completed", {
              workspacePath: this.workspacePath,
              totalInBatch,
            })
            if (this.stateManager.state === "Error") return
            if (totalInBatch > 0) {
              this.stateManager.setSystemState("Indexed", "File changes processed. Index up-to-date.")
            } else if (this.stateManager.state === "Indexing") {
              this.stateManager.setSystemState("Indexed", "Index up-to-date. File queue empty.")
            }
          }
        }),
        this.fileWatcher.onDidFinishBatchProcessing.on((summary: BatchProcessingSummary) => {
          if (this._partialFailurePending && !(summary.batchError instanceof EmbeddingProblem)) {
            const failedPaths = new Set(
              summary.processedFiles
                .filter((item) => item.status === "error" || item.status === "local_error")
                .map((item) => item.path),
            )
            if (!summary.batchError && failedPaths.size === 0) {
              this.fileWatcher.setCollecting(true)
              this.stateManager.setSystemState("Standby", this._partialMessage(Math.max(1, this._partialFailedFiles)))
              return
            }
            log.warn("file watcher batch had failures while partial index pending", {
              workspacePath: this.workspacePath,
              failedFiles: failedPaths.size,
              err: summary.batchError,
            })
            if (failedPaths.size > 0) this._partialFailedFiles = failedPaths.size
            if (summary.batchError) this._partialFailureError = summary.batchError.message
            void this._markStorePartial(Math.max(1, this._partialFailedFiles), this._partialFailureError)
              .catch((err) => log.warn("failed to refresh partial metadata after watcher batch", { err }))
              .then(() => {
                if (!this._partialFailurePending) return
                this.fileWatcher.setCollecting(true)
                this.stateManager.setSystemState("Standby", this._partialMessage(Math.max(1, this._partialFailedFiles)))
              })
            return
          }
          if (!summary.batchError) return
          log.error("batch processing failed", { err: summary.batchError })
          this.overlay?.prepare()
          this.stateManager.setSystemState("Error", `Failed to process file changes: ${summary.batchError.message}`)
          if (summary.batchError instanceof EmbeddingProblem) this.stopWatcher()
          else this.emitError("orchestrator:watcher", summary.batchError, "watcher")
        }),
      ]
      this.fileWatcher.setCollecting(false)
      log.info("file watcher is initialized in drain-only mode", { workspacePath: this.workspacePath })
    } catch (err) {
      log.error("failed to start file watcher", { err })
      throw err
    }
  }

  public startIndexing(trigger: IndexingTelemetryTrigger = "background"): Promise<void> {
    if (this._active) return this._active
    const task = this.runIndexing(trigger).finally(() => {
      if (this._active === task) this._active = undefined
    })
    this._active = task
    return task
  }

  public triggerRescan(): Promise<void> {
    return this.startIndexing("manual")
  }

  private async runIndexing(trigger: IndexingTelemetryTrigger): Promise<void> {
    log.info("indexing start requested", {
      workspacePath: this.workspacePath,
      state: this.stateManager.state,
      featureConfigured: this.configManager.isFeatureConfigured,
      trigger,
    })

    if (!this.workspacePath) {
      this.stateManager.setSystemState("Error", "Indexing requires a workspace folder.")
      log.warn("start rejected: no workspace path")
      return
    }

    if (!this.configManager.isFeatureConfigured) {
      this.stateManager.setSystemState("Standby", "Missing configuration. Save your settings to start indexing.")
      log.warn("start rejected: missing configuration")
      return
    }

    if (
      this._isProcessing ||
      (this.stateManager.state !== "Standby" &&
        this.stateManager.state !== "Error" &&
        this.stateManager.state !== "Indexed")
    ) {
      log.warn("start rejected", { state: this.stateManager.state })
      return
    }

    this._cancelRequested = false
    this._isProcessing = true
    this.stateManager.setSystemState("Indexing", "Initializing services...")

    let started = false
    let source: IndexingTelemetrySource = "watcher"
    let mode: IndexingTelemetryMode | undefined

    try {
      this.overlay?.prepare()
      await this._startWatcher()

      if (this._cancelRequested) {
        this.stateManager.setSystemState("Standby", "Indexing cancelled.")
        return
      }

      source = "scan"
      const collectionCreated = await this.vectorStore.initialize()
      log.info("vector store initialized", { workspacePath: this.workspacePath, collectionCreated })
      started = true

      if (this._cancelRequested) {
        this.stateManager.setSystemState("Standby", "Indexing cancelled.")
        return
      }

      if (this.overlay) {
        if (!collectionCreated) await this.vectorStore.clearCollection()
        await this.cacheManager.clearCacheFile()
        this.cacheManager.seedHashes(this.overlay.seed())
        await this.cacheManager.flush?.()
        log.info("seeded worktree index from shared baseline", {
          workspacePath: this.workspacePath,
          baselinePath: this.overlay.baselinePath,
          files: this.overlay.baseline.size,
        })
      }

      const storeState = this.overlay
        ? "empty"
        : collectionCreated
          ? "empty"
          : this.vectorStore.getIndexingState
            ? await this.vectorStore.getIndexingState()
            : (await this.vectorStore.hasIndexedData())
              ? "complete"
              : "empty"
      const hasExistingData = storeState === "complete"
      const resuming = !this.overlay && storeState === "partial"
      const fresh = Boolean(this.overlay || collectionCreated || storeState === "empty")

      if (!this.overlay && storeState === "empty") {
        if (!collectionCreated) await this.vectorStore.clearCollection()
        await this.cacheManager.clearCacheFile()
        log.info("cleared indexing cache before full scan", {
          workspacePath: this.workspacePath,
          collectionCreated,
        })
      }
      log.info("checked vector store indexed data", {
        workspacePath: this.workspacePath,
        storeState,
        hasExistingData,
        resuming,
        collectionCreated,
      })

      if (this._cancelRequested) {
        this.stateManager.setSystemState("Standby", "Indexing cancelled.")
        return
      }

      mode = hasExistingData && !collectionCreated ? "incremental" : "full"

      if (mode === "incremental") {
        log.info("collection has existing data, running incremental scan")

        this.stateManager.setSystemState("Indexing", "Checking for new or modified files...")
        // Narrow incremental scans must not wipe partial incomplete_files metadata while partial is pending.
        if (!this._partialFailurePending) await this.vectorStore.markIndexingIncomplete()
        await this._runScan(mode, trigger, { resuming: false, fresh: false })
      } else if (resuming) {
        log.info("collection has partial data from an interrupted scan, resuming", {
          workspacePath: this.workspacePath,
        })
        this.stateManager.setSystemState("Indexing", "Resuming interrupted workspace scan...")
        await this.vectorStore.markIndexingIncomplete()
        await this._runScan(mode, trigger, { resuming: true, fresh: false })
      } else {
        log.info("running full scan", {
          workspacePath: this.workspacePath,
          hasExistingData,
          collectionCreated,
        })
        this.stateManager.setSystemState("Indexing", "Services ready. Starting workspace scan...")
        await this.vectorStore.markIndexingIncomplete()
        await this._runScan(mode, trigger, { resuming: false, fresh })
      }
    } catch (err) {
      log.error("error during indexing", { err })
      if (!(err instanceof EmbeddingProblem)) this.emitError("orchestrator:startIndexing", err, source, trigger, mode)

      if (started) {
        log.info("indexing failed after starting; preserving cache for retry")
      } else {
        log.info("failed to connect to vector store; preserving cache for future incremental scan")
      }

      const msg = err instanceof Error ? err.message : "Unknown error"
      this.stateManager.setSystemState("Error", `Failed during initial scan: ${msg}`)
      this.stopWatcher()
    } finally {
      this._isProcessing = false
      log.info("indexing start flow finished", {
        workspacePath: this.workspacePath,
        state: this.stateManager.state,
      })
    }
  }

  private async _runScan(
    mode: IndexingTelemetryMode,
    trigger: IndexingTelemetryTrigger,
    options: { resuming: boolean; fresh: boolean },
  ): Promise<void> {
    if (this._cancelRequested) {
      if (mode === "incremental" && !options.resuming && !this._partialFailurePending) {
        await this.vectorStore.markIndexingComplete()
      }
      this.stateManager.setSystemState("Standby", "Indexing cancelled.")
      log.info("scan skipped: cancellation was requested", { workspacePath: this.workspacePath, mode })
      return
    }

    log.info("starting workspace scan", { workspacePath: this.workspacePath, mode, resuming: options.resuming })
    let cumulativeFilesIndexed = 0
    let cumulativeFilesFound = 0
    const batchErrors: Error[] = []

    const handleFileParsed = () => {
      cumulativeFilesFound += 1
      this.stateManager.reportFileProgress(cumulativeFilesIndexed, cumulativeFilesFound)
    }

    const handleFilesIndexed = (indexedCount: number) => {
      cumulativeFilesIndexed += indexedCount
      this.stateManager.reportFileProgress(cumulativeFilesIndexed, cumulativeFilesFound)
    }

    let bulkEnded = false
    // While this folder waits for a free scan slot, say so instead of showing 0%.
    const reportQueued = (ahead: number) => {
      if (this._cancelRequested) return
      this.stateManager.setSystemState(
        "Indexing",
        ahead <= 1
          ? "Queued, waiting for another folder to finish scanning..."
          : `Queued, waiting for ${ahead} other folders to finish scanning...`,
      )
    }
    this.vectorStore.beginBulkWrite?.()
    try {
      const result = await this.scanner.scanDirectory(
        this.workspacePath,
        (batchError: Error) => {
          log.error(`error during ${mode} scan batch`, { err: batchError })
          batchErrors.push(batchError)
        },
        handleFilesIndexed,
        handleFileParsed,
        mode,
        { resume: options.resuming, fresh: options.fresh, onQueued: reportQueued },
      )

      log.info("workspace scan completed", {
        workspacePath: this.workspacePath,
        mode,
        resuming: options.resuming,
        filesDiscovered: cumulativeFilesFound,
        filesIndexed: cumulativeFilesIndexed,
        scanProcessed: result.stats.processed,
        scanSkipped: result.stats.skipped,
        totalBlocks: result.totalBlockCount,
        batchErrorCount: batchErrors.length,
      })

      if (this._cancelRequested || this.scanner.isCancelled) {
        await this.cacheManager.flush?.()
        if (
          mode === "incremental" &&
          !options.resuming &&
          !this._partialFailurePending &&
          result.stats.processed === 0 &&
          batchErrors.length === 0
        ) {
          await this.vectorStore.markIndexingComplete()
          log.info("preserved unchanged index after cancelled scan", { workspacePath: this.workspacePath })
        }
        this._isProcessing = false
        if (this.stateManager.state !== "Error") {
          this.stateManager.setSystemState("Standby", "Indexing cancelled.")
        }
        log.info("workspace scan cancelled", { workspacePath: this.workspacePath, mode })
        return
      }

      const problem = batchErrors.find((error) => error instanceof EmbeddingProblem)
      if (problem) throw problem

      if (this.overlay && batchErrors.length > 0) {
        throw batchErrors[0]
      }

      if (mode === "full") {
        // Validate scan results; during a resumed scan, 0 new files found (or 0 errors)
        // is expected when prior progress already indexed the workspace.
        if (!options.resuming && cumulativeFilesIndexed === 0 && cumulativeFilesFound > 0) {
          const first = batchErrors.at(0)
          const msg = first ? first.message : "No blocks were indexed"
          throw new Error(`Indexing failed: ${msg}`)
        }

        if (batchErrors.length > 0 && cumulativeFilesFound > 0) {
          if (cumulativeFilesIndexed === 0) {
            const first = batchErrors.at(0)
            const msg = first ? first.message : "No blocks were indexed"
            throw new Error(`Indexing failed: ${msg}`)
          }
          const failureRate = (cumulativeFilesFound - cumulativeFilesIndexed) / cumulativeFilesFound
          if (failureRate > 0.1) {
            const first = batchErrors.at(0)
            const msg = first ? first.message : "Unknown batch error"
            throw new Error(
              `Indexing partially failed: Only ${cumulativeFilesIndexed} of ${cumulativeFilesFound} files were indexed. ${msg}`,
            )
          }
        }
      }

      const failedEmbeddingFiles = result.failedEmbeddingFiles ?? 0
      if (!this._cancelRequested && failedEmbeddingFiles > 0) {
        // Partial completion: keep already-embedded rows queryable, keep failed hashes uncached for retry,
        // never stop watcher (return normally so catch block does not tear down watcher).
        this._partialFailurePending = true
        this._partialFailedFiles = failedEmbeddingFiles
        this._partialFailureError = result.firstEmbeddingError
        await this.cacheManager.flush?.()
        bulkEnded = true
        await this.vectorStore.endBulkWrite?.({ compact: true })
        await this._markStorePartial(failedEmbeddingFiles, result.firstEmbeddingError)
        this.fileWatcher.setCollecting(true)
        this.stateManager.setSystemState("Standby", this._partialMessage(failedEmbeddingFiles))
        log.warn("workspace scan finished with partial embedding failures", {
          workspacePath: this.workspacePath,
          failedEmbeddingFiles,
        })
        try {
          this.emitTelemetry({
            ...this.getTelemetryMeta(),
            type: "completed",
            source: "scan",
            trigger,
            mode,
            filesIndexed: cumulativeFilesIndexed,
            filesDiscovered: cumulativeFilesFound,
            totalBlocks: result.totalBlockCount,
            batchErrors: batchErrors.length,
          })
        } catch (telemetryErr) {
          log.warn("failed to emit partial scan telemetry", { err: telemetryErr })
        }
        return
      }

      const fullCoverage = mode === "full" || options.resuming
      if (this._partialFailurePending && !fullCoverage) {
        // Narrow incremental scan finished cleanly, but it did not cover the failed files' retry scope:
        // keep partial Standby status and on-disk incomplete metadata until a full/resuming scan succeeds.
        await this.cacheManager.flush?.()
        bulkEnded = true
        await this.vectorStore.endBulkWrite?.({ compact: true })
        const pendingCount = Math.max(1, this._partialFailedFiles)
        await this._markStorePartial(pendingCount, this._partialFailureError)
        this.fileWatcher.setCollecting(true)
        this.stateManager.setSystemState("Standby", this._partialMessage(pendingCount))
        this.emitTelemetry({
          ...this.getTelemetryMeta(),
          type: "completed",
          source: "scan",
          trigger,
          mode,
          filesIndexed: cumulativeFilesIndexed,
          filesDiscovered: cumulativeFilesFound,
          totalBlocks: result.totalBlockCount,
          batchErrors: batchErrors.length,
        })
        return
      }

      this._partialFailurePending = false
      this._partialFailedFiles = 0
      this._partialFailureError = undefined
      this.overlay?.reconcile(this.cacheManager.getAllHashes())
      await this.cacheManager.flush?.()
      bulkEnded = true
      await this.vectorStore.endBulkWrite?.({ compact: true })
      await this.vectorStore.markIndexingComplete()
      await this.vectorStore.close?.()
      this.fileWatcher.setCollecting(true)
      this.stateManager.setSystemState("Indexed", "File watcher started. Index up-to-date.")
      log.info("workspace scan finalized", {
        workspacePath: this.workspacePath,
        mode,
        resuming: options.resuming,
        filesIndexed: cumulativeFilesIndexed,
        filesDiscovered: cumulativeFilesFound,
      })

      this.emitTelemetry({
        ...this.getTelemetryMeta(),
        type: "completed",
        source: "scan",
        trigger,
        mode,
        filesIndexed: cumulativeFilesIndexed,
        filesDiscovered: cumulativeFilesFound,
        totalBlocks: result.totalBlockCount,
        batchErrors: batchErrors.length,
      })
    } finally {
      if (!bulkEnded) {
        await this.vectorStore.endBulkWrite?.({ compact: false })
      }
    }
  }

  public async shutdown(): Promise<void> {
    this._cancelRequested = true
    this.scanner.cancel()
    this.fileWatcher.setCollecting(false)
    await this._active
    for (const sub of this._fileWatcherSubscriptions) sub.dispose()
    this._fileWatcherSubscriptions = []
    if (this.fileWatcher.shutdown) await this.fileWatcher.shutdown()
    else this.fileWatcher.dispose()
    await this.cacheManager.flush?.()
    await this.vectorStore.close?.()
    this._isProcessing = false
  }

  public stopWatcher(): void {
    log.info("stopping file watcher", { workspacePath: this.workspacePath })
    this.fileWatcher.dispose()
    this.scanner.cancel()
    for (const sub of this._fileWatcherSubscriptions) sub.dispose()
    this._fileWatcherSubscriptions = []

    if (this.stateManager.state !== "Error") {
      this.stateManager.setSystemState("Standby", "File watcher stopped.")
    }
    this._isProcessing = false
    log.info("file watcher stopped", { workspacePath: this.workspacePath, state: this.stateManager.state })
  }

  public cancelIndexing(): void {
    log.info("cancelling indexing", { workspacePath: this.workspacePath })
    this._cancelRequested = true
    this.scanner.cancel()
    this.stopWatcher()
    this.stateManager.setSystemState("Standby", "Indexing cancelled.")
    this._isProcessing = false
    log.info("indexing cancelled", { workspacePath: this.workspacePath })
  }

  public async clearIndexData(): Promise<void> {
    this._isProcessing = true
    log.info("clearing index data", { workspacePath: this.workspacePath })

    try {
      this.stopWatcher()

      try {
        if (this.configManager.isFeatureConfigured) {
          await this.vectorStore.deleteCollection()
        } else {
          log.warn("service not configured, skipping vector collection clear")
        }
      } catch (err: any) {
        log.error("failed to clear vector collection", { err })
        this.stateManager.setSystemState("Error", `Failed to clear vector collection: ${err.message}`)
      }

      await this.cacheManager.clearCacheFile()
      this._partialFailurePending = false
      this._partialFailedFiles = 0
      this._partialFailureError = undefined

      if (this.stateManager.state !== "Error") {
        this.stateManager.setSystemState("Standby", "Index data cleared successfully.")
      }
    } finally {
      this._isProcessing = false
      log.info("finished clearing index data", {
        workspacePath: this.workspacePath,
        state: this.stateManager.state,
      })
    }
  }

  public get state(): IndexingState {
    return this.stateManager.state
  }

  /** True while an initial/resumed scan or its setup is running; false once idle Indexed/Standby or cancelled. */
  public isScanInProgress(): boolean {
    return this._isProcessing
  }

  public getVectorStore(): IVectorStore {
    return this.vectorStore
  }
}
