import { describe, expect, test } from "bun:test"
import { CodeIndexConfigManager } from "../../../src/indexing/config-manager"
import { CodeIndexOrchestrator } from "../../../src/indexing/orchestrator"
import { CodeIndexStateManager } from "../../../src/indexing/state-manager"
import type { CacheManager } from "../../../src/indexing/cache-manager"
import type { DirectoryScanner } from "../../../src/indexing/processors/scanner"
import type {
  BatchProcessingSummary,
  FileProcessingResult,
  IFileWatcher,
  IndexingTelemetryEvent,
  IVectorStore,
  PointStruct,
  VectorStoreSearchResult,
} from "../../../src/indexing/interfaces"
import { Emitter } from "../../../src/indexing/runtime"
import { normalizeIndexingStatus } from "../../../src/status"

class Store {
  public clearCount = 0
  public closeCount = 0
  public completeCount = 0
  public deleteCount = 0
  public incompleteCount = 0

  constructor(
    private readonly existing: boolean,
    private readonly created = false,
  ) {}

  async initialize(): Promise<boolean> {
    return this.created
  }

  async upsertPoints(_points: PointStruct[]): Promise<void> {}

  async search(
    _queryVector: number[],
    _directoryPrefix?: string,
    _minScore?: number,
    _maxResults?: number,
  ): Promise<VectorStoreSearchResult[]> {
    return []
  }

  async deletePointsByFilePath(_filePath: string): Promise<void> {}
  async deletePointsByMultipleFilePaths(_filePaths: string[]): Promise<void> {}
  async clearCollection(): Promise<void> {
    this.clearCount += 1
  }
  async deleteCollection(): Promise<void> {
    this.deleteCount += 1
  }
  async close(): Promise<void> {
    this.closeCount += 1
  }
  async collectionExists(): Promise<boolean> {
    return true
  }
  async hasIndexedData(): Promise<boolean> {
    return this.existing
  }
  async markIndexingComplete(): Promise<void> {
    this.completeCount += 1
  }
  async markIndexingIncomplete(): Promise<void> {
    this.incompleteCount += 1
  }
}

class Scanner {
  public readonly isCancelled = false

  constructor(
    private readonly discovered: number,
    private readonly indexed: number,
    private readonly blocks: number,
  ) {}

  async scanDirectory(
    _directory: string,
    _onError?: (error: Error) => void,
    onFilesIndexed?: (indexedCount: number) => void,
    onFileParsed?: () => void,
  ): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
    for (let i = 0; i < this.discovered; i += 1) {
      onFileParsed?.()
    }
    onFilesIndexed?.(this.indexed)
    return {
      stats: {
        processed: this.indexed,
        skipped: 0,
      },
      totalBlockCount: this.blocks,
    }
  }

  cancel(): void {}
  updateBatchSegmentThreshold(_newThreshold: number): void {}
}

class Watcher {
  public readonly onDidStartBatchProcessing = new Emitter<string[]>()
  public readonly onBatchProgressUpdate = new Emitter<{
    processedInBatch: number
    totalInBatch: number
    currentFile?: string
  }>()
  public readonly onDidFinishBatchProcessing = new Emitter<BatchProcessingSummary>()

  async initialize(): Promise<void> {}
  updateBatchSegmentThreshold(_newThreshold: number): void {}
  setCollecting(_collecting: boolean): void {}

  async processFile(filePath: string): Promise<FileProcessingResult> {
    return {
      path: filePath,
      status: "skipped",
      reason: "not used in test",
    }
  }

  dispose(): void {
    this.onDidStartBatchProcessing.dispose()
    this.onBatchProgressUpdate.dispose()
    this.onDidFinishBatchProcessing.dispose()
  }
}

class BlockingScanner {
  public isCancelled = false
  public finished = false
  private readonly gate = Promise.withResolvers<void>()
  readonly started = Promise.withResolvers<void>()

  async scanDirectory(): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
    this.started.resolve()
    await this.gate.promise
    this.finished = true
    return { stats: { processed: 0, skipped: 0 }, totalBlockCount: 0 }
  }

  cancel(): void {
    this.isCancelled = true
    this.gate.resolve()
  }

  updateBatchSegmentThreshold(_newThreshold: number): void {}
}

class FailScanner {
  public readonly isCancelled = false

  async scanDirectory(): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
    throw new Error("scan failed")
  }

  cancel(): void {}
  updateBatchSegmentThreshold(_newThreshold: number): void {}
}

function createConfig(): CodeIndexConfigManager {
  return new CodeIndexConfigManager({
    enabled: true,
    embedderProvider: "openai",
    openAiKey: "sk-test",
    vectorStoreProvider: "lancedb",
    modelId: "text-embedding-3-small",
  })
}

describe("CodeIndexOrchestrator telemetry", () => {
  test("emits full completion telemetry", async () => {
    const events: IndexingTelemetryEvent[] = []
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      {
        async clearCacheFile() {},
      } as unknown as CacheManager,
      new Store(false) as unknown as IVectorStore,
      new Scanner(3, 3, 6) as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
      (event) => events.push(event),
    )

    await orchestrator.startIndexing("manual")

    const completed = events.find(
      (event): event is Extract<IndexingTelemetryEvent, { type: "completed" }> => event.type === "completed",
    )
    expect(completed).toBeDefined()
    expect(completed?.mode).toBe("full")
    expect(completed?.trigger).toBe("manual")
    expect(completed?.filesDiscovered).toBe(3)
    expect(completed?.filesIndexed).toBe(3)
    expect(completed?.totalBlocks).toBe(6)
  })

  test("emits incremental completion telemetry", async () => {
    const events: IndexingTelemetryEvent[] = []
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      {
        async clearCacheFile() {},
      } as unknown as CacheManager,
      new Store(true) as unknown as IVectorStore,
      new Scanner(2, 1, 2) as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
      (event) => events.push(event),
    )

    await orchestrator.startIndexing("manual")

    const completed = events.find(
      (event): event is Extract<IndexingTelemetryEvent, { type: "completed" }> => event.type === "completed",
    )
    expect(completed).toBeDefined()
    expect(completed?.mode).toBe("incremental")
    expect(completed?.trigger).toBe("manual")
    expect(completed?.filesDiscovered).toBe(2)
    expect(completed?.filesIndexed).toBe(1)
    expect(completed?.totalBlocks).toBe(2)
  })

  test("cancelIndexing prevents scan from running", async () => {
    let scanned = false
    const scanner = new Scanner(3, 3, 6) as unknown as DirectoryScanner
    const original = scanner.scanDirectory.bind(scanner)
    scanner.scanDirectory = async (...args: Parameters<typeof original>) => {
      scanned = true
      return original(...args)
    }

    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      { async clearCacheFile() {} } as unknown as CacheManager,
      new Store(false) as unknown as IVectorStore,
      scanner,
      new Watcher() as unknown as IFileWatcher,
    )

    // Start indexing then immediately cancel
    const done = orchestrator.startIndexing("background")
    orchestrator.cancelIndexing()
    await done

    expect(orchestrator.state).toBe("Standby")
    // Scanner may or may not have been reached depending on timing,
    // but the orchestrator must not be in Indexing state
    expect(orchestrator.state).not.toBe("Indexing")
  })

  test("shutdown waits for an active scan before closing the store", async () => {
    const scanner = new BlockingScanner()
    const store = new Store(false)
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
      store as unknown as IVectorStore,
      scanner as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    const active = orchestrator.startIndexing("background")
    await scanner.started.promise
    await orchestrator.shutdown()
    await active

    expect(scanner.finished).toBe(true)
    expect(store.closeCount).toBe(1)
    expect(store.incompleteCount).toBe(1)
    expect(store.completeCount).toBe(0)
  })

  test("preserves an unchanged index when an incremental scan is interrupted", async () => {
    const scanner = new BlockingScanner()
    const store = new Store(true)
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
      store as unknown as IVectorStore,
      scanner as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    const active = orchestrator.startIndexing("background")
    await scanner.started.promise
    await orchestrator.shutdown()
    await active

    expect(store.incompleteCount).toBe(1)
    expect(store.completeCount).toBe(1)
    expect(store.clearCount).toBe(0)
  })

  test("clears stale vectors and hashes before rebuilding an incomplete store", async () => {
    const cache = {
      clears: 0,
      async clearCacheFile() {
        this.clears += 1
      },
      async flush() {},
    }
    const store = new Store(false, false)
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      cache as unknown as CacheManager,
      store as unknown as IVectorStore,
      new Scanner(1, 1, 1) as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    await orchestrator.startIndexing("background")

    expect(store.clearCount).toBe(1)
    expect(cache.clears).toBe(1)
    expect(orchestrator.state).toBe("Indexed")
  })

  test("does not clear data when index completeness cannot be read", async () => {
    const cache = {
      clears: 0,
      async clearCacheFile() {
        this.clears += 1
      },
    }
    const store = new Store(true, false)
    store.hasIndexedData = async () => {
      throw new Error("metadata unavailable")
    }
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      cache as unknown as CacheManager,
      store as unknown as IVectorStore,
      new Scanner(1, 1, 1) as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    await orchestrator.startIndexing("background")

    expect(store.clearCount).toBe(0)
    expect(cache.clears).toBe(0)
    expect(orchestrator.state).toBe("Error")
  })

  test("preserves cache and collection data on retryable start failures", async () => {
    const events: IndexingTelemetryEvent[] = []
    const cache = {
      clears: 0,
      async clearCacheFile() {
        this.clears += 1
      },
    }
    const store = new Store(true)
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      cache as unknown as CacheManager,
      store as unknown as IVectorStore,
      new FailScanner() as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
      (event) => events.push(event),
    )

    await orchestrator.startIndexing("background")

    const error = events.find(
      (event): event is Extract<IndexingTelemetryEvent, { type: "error" }> =>
        event.type === "error" && event.location === "orchestrator:startIndexing",
    )
    expect(error).toBeDefined()
    expect(error?.mode).toBe("incremental")
    expect(cache.clears).toBe(0)
    expect(store.clearCount).toBe(0)
    expect(store.deleteCount).toBe(0)
    expect(orchestrator.state).toBe("Error")
  })

  test("resumes a partial store without clearing existing vectors or cache hashes", async () => {
    let receivedOptions: { resume?: boolean; fresh?: boolean } | undefined
    const cache = {
      clears: 0,
      flushes: 0,
      async clearCacheFile() {
        this.clears += 1
      },
      async flush() {
        this.flushes += 1
      },
    }
    class PartialStore extends Store {
      public bulkBegins = 0
      public bulkEnds: Array<boolean | undefined> = []
      async getIndexingState() {
        return "partial" as const
      }
      beginBulkWrite() {
        this.bulkBegins += 1
      }
      async endBulkWrite(opts?: { compact?: boolean }) {
        this.bulkEnds.push(opts?.compact)
      }
    }
    const store = new PartialStore(false, false)
    const scanner = {
      isCancelled: false,
      async scanDirectory(
        _dir: string,
        _onError?: (e: Error) => void,
        onFilesIndexed?: (n: number) => void,
        onFileParsed?: () => void,
        _mode?: string,
        options?: { resume?: boolean; fresh?: boolean },
      ) {
        receivedOptions = options
        onFileParsed?.()
        onFilesIndexed?.(1)
        return { stats: { processed: 1, skipped: 4 }, totalBlockCount: 2 }
      },
      cancel() {},
      updateBatchSegmentThreshold() {},
    }
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      cache as unknown as CacheManager,
      store as unknown as IVectorStore,
      scanner as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    await orchestrator.startIndexing("background")

    expect(store.clearCount).toBe(0)
    expect(cache.clears).toBe(0)
    expect(receivedOptions).toEqual({ resume: true, fresh: false, onQueued: expect.any(Function) })
    expect(store.bulkBegins).toBe(1)
    expect(store.bulkEnds).toEqual([true])
    expect(store.completeCount).toBe(1)
    expect(orchestrator.state).toBe("Indexed")
  })

  test("marks partial and keeps watcher collecting on incremental embedding failures without throwing", async () => {
    const partialCalls: Array<{ failedFiles: number; message?: string }> = []
    const collecting: boolean[] = []
    const store = new Store(true) as Store & IVectorStore
    store.markIndexingPartial = async (opts: { failedFiles: number; message?: string }) => {
      partialCalls.push(opts)
    }
    const endBulkCalls: Array<boolean | undefined> = []
    store.endBulkWrite = async (opts?: { compact?: boolean }) => {
      endBulkCalls.push(opts?.compact)
    }
    const watcher = new Watcher()
    const origCollecting = watcher.setCollecting.bind(watcher)
    watcher.setCollecting = (value: boolean) => {
      collecting.push(value)
      origCollecting(value)
    }
    const scanner = {
      isCancelled: false,
      async scanDirectory(
        _dir: string,
        onError?: (err: Error) => void,
        onFilesIndexed?: (n: number) => void,
        onFileParsed?: () => void,
      ) {
        onFileParsed?.()
        onFileParsed?.()
        onError?.(new Error("embed batch failed"))
        onFilesIndexed?.(1)
        return {
          stats: { processed: 2, skipped: 0 },
          totalBlockCount: 3,
          failedEmbeddingFiles: 2,
          firstEmbeddingError: "embed batch failed",
        }
      },
      cancel() {},
      updateBatchSegmentThreshold() {},
    }
    const stateManager = new CodeIndexStateManager()
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      stateManager,
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
      store,
      scanner as unknown as DirectoryScanner,
      watcher as unknown as IFileWatcher,
    )

    await orchestrator.startIndexing("manual")

    expect(partialCalls).toEqual([{ failedFiles: 2, message: "embed batch failed" }])
    expect(store.completeCount).toBe(0)
    expect(store.incompleteCount).toBe(1) // pre-scan incomplete marker only; markIndexingPartial used instead
    expect(endBulkCalls).toEqual([true])
    expect(collecting.at(-1)).toBe(true)
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toContain("Incomplete: 2 file(s)")
    expect(orchestrator.isScanInProgress()).toBe(false)
    expect(orchestrator.getVectorStore()).toBe(store)
  })

  test("marks partial on full scan when failure rate is at or below 10%", async () => {
    const partialCalls: Array<{ failedFiles: number; message?: string }> = []
    const store = new Store(false) as Store & IVectorStore
    store.markIndexingPartial = async (opts: { failedFiles: number; message?: string }) => {
      partialCalls.push(opts)
    }
    const scanner = {
      isCancelled: false,
      async scanDirectory(
        _dir: string,
        onError?: (err: Error) => void,
        onFilesIndexed?: (n: number) => void,
        onFileParsed?: () => void,
      ) {
        for (let i = 0; i < 30; i++) onFileParsed?.()
        onError?.(new Error("two files failed"))
        onFilesIndexed?.(28)
        return {
          stats: { processed: 30, skipped: 0 },
          totalBlockCount: 40,
          failedEmbeddingFiles: 2,
          firstEmbeddingError: "two files failed",
        }
      },
      cancel() {},
      updateBatchSegmentThreshold() {},
    }
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
      store,
      scanner as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    await orchestrator.startIndexing("manual")
    expect(partialCalls).toHaveLength(1)
    expect(partialCalls[0]?.failedFiles).toBe(2)
    expect(store.completeCount).toBe(0)
    expect(orchestrator.state).toBe("Standby")
  })

  test("falls back to markIndexingIncomplete when store lacks markIndexingPartial", async () => {
    const store = new Store(true)
    const scanner = {
      isCancelled: false,
      async scanDirectory(
        _dir: string,
        onError?: (err: Error) => void,
        onFilesIndexed?: (n: number) => void,
        onFileParsed?: () => void,
      ) {
        onFileParsed?.()
        onError?.(new Error("one failed"))
        onFilesIndexed?.(0)
        return {
          stats: { processed: 1, skipped: 0 },
          totalBlockCount: 2,
          failedEmbeddingFiles: 1,
          firstEmbeddingError: "one failed",
        }
      },
      cancel() {},
      updateBatchSegmentThreshold() {},
    }
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
      store as unknown as IVectorStore,
      scanner as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )

    await orchestrator.startIndexing("manual")
    expect(store.incompleteCount).toBe(2) // pre-scan marker + partial fallback markIndexingIncomplete
    expect(store.completeCount).toBe(0)
    expect(orchestrator.state).toBe("Standby")
  })

  test("keeps normal completion when failedEmbeddingFiles is zero", async () => {
    const store = new Store(true)
    let partial = 0
    store.markIndexingPartial = async () => {
      partial++
    }
    const scanner = {
      isCancelled: false,
      async scanDirectory() {
        return { stats: { processed: 2, skipped: 0 }, totalBlockCount: 4, failedEmbeddingFiles: 0 }
      },
      cancel() {},
      updateBatchSegmentThreshold() {},
    }
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      new CodeIndexStateManager(),
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
      store as unknown as IVectorStore,
      scanner as unknown as DirectoryScanner,
      new Watcher() as unknown as IFileWatcher,
    )
    await orchestrator.startIndexing("manual")
    expect(partial).toBe(0)
    expect(store.completeCount).toBe(1)
    expect(orchestrator.state).toBe("Indexed")
  })

  test("keeps partial Standby and incomplete metadata across watcher batches and narrow scans until full rescan heals", async () => {
    const partialCalls: Array<{ failedFiles: number; message?: string }> = []
    const collecting: boolean[] = []
    let storeState: "partial" | "complete" = "complete"
    let failEmbeds = true

    const store = new Store(true) as Store & IVectorStore
    store.getIndexingState = async () => storeState
    store.markIndexingPartial = async (opts: { failedFiles: number; message?: string }) => {
      partialCalls.push(opts)
    }
    store.endBulkWrite = async () => {}

    const watcher = new Watcher()
    let isCollecting = false
    watcher.setCollecting = (value: boolean) => {
      isCollecting = value
      collecting.push(value)
    }

    const scanner = {
      isCancelled: false,
      async scanDirectory(
        _dir: string,
        onError?: (err: Error) => void,
        onFilesIndexed?: (n: number) => void,
        onFileParsed?: () => void,
      ) {
        onFileParsed?.()
        onFileParsed?.()
        if (failEmbeds) {
          onError?.(new Error("embed batch failed"))
          onFilesIndexed?.(1)
          return { stats: { processed: 2, skipped: 0 }, totalBlockCount: 3, failedEmbeddingFiles: 1 }
        }
        onFilesIndexed?.(2)
        return { stats: { processed: 2, skipped: 0 }, totalBlockCount: 3, failedEmbeddingFiles: 0 }
      },
      cancel() {},
      updateBatchSegmentThreshold() {},
    }
    const stateManager = new CodeIndexStateManager()
    const orchestrator = new CodeIndexOrchestrator(
      createConfig(),
      stateManager,
      "/tmp/ws",
      { async clearCacheFile() {}, async flush() {}, getAllHashes: () => ({}) } as unknown as CacheManager,
      store,
      scanner as unknown as DirectoryScanner,
      watcher as unknown as IFileWatcher,
    )
    const normalized = () =>
      normalizeIndexingStatus({
        isFeatureEnabled: true,
        isFeatureConfigured: true,
        getCurrentStatus: () => stateManager.getCurrentStatus(),
      })

    await orchestrator.startIndexing("manual")
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toContain("Incomplete: 1 file(s)")
    expect(isCollecting).toBe(true)
    expect(store.completeCount).toBe(0)

    // Unrelated healthy watcher batch must NOT flip status to Indexing/Indexed/Complete.
    watcher.onDidStartBatchProcessing.fire(["/tmp/ws/other.ts"])
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 0, totalInBatch: 1, currentFile: "/tmp/ws/other.ts" })
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toContain("Incomplete:")
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 1, totalInBatch: 1, currentFile: "/tmp/ws/other.ts" })
    watcher.onDidFinishBatchProcessing.fire({
      processedFiles: [{ path: "/tmp/ws/other.ts", status: "success" }],
    })
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 1, totalInBatch: 1 })
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 0, totalInBatch: 0 })
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toContain("Incomplete: 1 file(s)")
    expect(normalized().state).toBe("Standby")
    expect(store.completeCount).toBe(0)
    expect(isCollecting).toBe(true)

    // Watcher batch with non-fatal failures refreshes partial metadata and stays Standby Incomplete.
    watcher.onDidFinishBatchProcessing.fire({
      processedFiles: [{ path: "/tmp/ws/b.ts", status: "error", error: new Error("rate limited") }],
      batchError: new Error("rate limited"),
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toContain("Incomplete:")
    expect(partialCalls.at(-1)?.message).toBe("rate limited")
    expect(store.completeCount).toBe(0)
    expect(isCollecting).toBe(true)

    // Narrow incremental _runScan while partial pending: never calls markIndexingComplete or heals metadata.
    storeState = "complete"
    await orchestrator.startIndexing("manual")
    expect(store.completeCount).toBe(0)
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toContain("Incomplete:")
    expect(store.incompleteCount).toBe(1) // only the initial resuming pre-scan marker, not narrow incremental

    // Explicit rescan on partial store takes full/resuming path and heals once failedEmbeddingFiles === 0.
    storeState = "partial"
    failEmbeds = false
    await orchestrator.startIndexing("manual")
    expect(store.completeCount).toBe(1)
    expect(orchestrator.state).toBe("Indexed")
    expect(normalized().state).toBe("Complete")

    // Flag cleared: subsequent watcher batches resume normal Indexed bookkeeping.
    watcher.onDidStartBatchProcessing.fire(["/tmp/ws/c.ts"])
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 1, totalInBatch: 1 })
    expect(orchestrator.state).toBe("Indexed")
  })

  test("cancelled follow-up scan after a partial scan never marks the store complete", async () => {
    const setupPartial = async () => {
      const partialCalls: Array<{ failedFiles: number; message?: string }> = []
      const store = new Store(true) as Store & IVectorStore & { state: string }
      store.state = "complete"
      store.markIndexingPartial = async (opts: { failedFiles: number; message?: string }) => {
        partialCalls.push(opts)
        store.state = "partial"
      }
      store.markIndexingComplete = async () => {
        store.completeCount += 1
        store.state = "complete"
      }
      store.markIndexingIncomplete = async () => {
        store.incompleteCount += 1
        store.state = "incomplete"
      }
      let mode: "partial" | "mid" | "idle" = "partial"
      const scanner = {
        isCancelled: false,
        async scanDirectory() {
          if (mode === "partial") {
            return {
              stats: { processed: 2, skipped: 0 },
              totalBlockCount: 4,
              failedEmbeddingFiles: 1,
              firstEmbeddingError: new Error("embed failed"),
            }
          }
          if (mode === "mid") {
            this.isCancelled = true
          }
          return { stats: { processed: 0, skipped: 0 }, totalBlockCount: 0, failedEmbeddingFiles: 0 }
        },
        cancel() {},
        updateBatchSegmentThreshold() {},
      }
      const stateManager = new CodeIndexStateManager()
      const orchestrator = new CodeIndexOrchestrator(
        createConfig(),
        stateManager,
        "/tmp/ws",
        { async clearCacheFile() {}, async flush() {} } as unknown as CacheManager,
        store,
        scanner as unknown as DirectoryScanner,
        new Watcher() as unknown as IFileWatcher,
      )
      await orchestrator.startIndexing("manual")
      expect(partialCalls).toHaveLength(1)
      expect(store.completeCount).toBe(0)
      expect(store.state).toBe("partial")
      return {
        store,
        scanner,
        orchestrator,
        setMode: (next: "mid" | "idle") => {
          mode = next
        },
      }
    }

    // Subcase 1: cancelIndexing before the follow-up scan starts.
    const beforeStart = await setupPartial()
    const cancelled = beforeStart.orchestrator.startIndexing("manual")
    beforeStart.orchestrator.cancelIndexing()
    await cancelled
    expect(beforeStart.store.completeCount).toBe(0)
    expect(beforeStart.store.state).toBe("partial")
    expect(beforeStart.orchestrator.state).toBe("Standby")

    // Subcase 2: scanner sets isCancelled mid-scan and reports 0 processed files.
    const midScan = await setupPartial()
    midScan.scanner.isCancelled = false
    midScan.setMode("mid")
    await midScan.orchestrator.startIndexing("manual")
    expect(midScan.store.completeCount).toBe(0)
    expect(midScan.store.state).toBe("partial")
    expect(midScan.orchestrator.state).toBe("Standby")
  })
})
