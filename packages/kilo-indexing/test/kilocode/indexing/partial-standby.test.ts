import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import ignore from "ignore"
import { CacheManager } from "../../../src/indexing/cache-manager"
import { CodeIndexConfigManager } from "../../../src/indexing/config-manager"
import type { CodeBlock, ICodeParser, IEmbedder, IFileWatcher } from "../../../src/indexing/interfaces"
import type { BatchProcessingSummary } from "../../../src/indexing/interfaces/file-processor"
import { CodeIndexManager } from "../../../src/indexing/manager"
import { CodeIndexOrchestrator } from "../../../src/indexing/orchestrator"
import { DirectoryScanner } from "../../../src/indexing/processors/scanner"
import { CodeIndexSearchService } from "../../../src/indexing/search-service"
import { CodeIndexStateManager } from "../../../src/indexing/state-manager"
import { Emitter } from "../../../src/indexing/runtime"
import { loadLanceDB } from "../../../src/indexing/vector-store/lancedb-loader"
import { LanceDBVectorStore } from "../../../src/indexing/vector-store/lancedb-vector-store"
import { normalizeIndexingStatus } from "../../../src/status"

const profile = { provider: "openai", modelId: "partial-test-model", dimension: 4 } as const

const dirs: string[] = []
const stores: LanceDBVectorStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

class TestWatcher implements IFileWatcher {
  readonly onDidStartBatchProcessing = new Emitter<string[]>()
  readonly onBatchProgressUpdate = new Emitter<{
    processedInBatch: number
    totalInBatch: number
    currentFile?: string
  }>()
  readonly onDidFinishBatchProcessing = new Emitter<BatchProcessingSummary>()
  collecting = false

  async initialize(): Promise<void> {}
  updateBatchSegmentThreshold(_n: number): void {}
  setCollecting(collecting: boolean): void {
    this.collecting = collecting
  }
  async processFile() {
    return { path: "", status: "skipped" as const }
  }
  dispose(): void {}
}

class TestParser implements ICodeParser {
  async parseFile(filePath: string, opts?: { content?: string; fileHash?: string }): Promise<CodeBlock[]> {
    const content = opts?.content ?? ""
    return [
      {
        file_path: filePath,
        identifier: null,
        type: "definition.function",
        start_line: 1,
        end_line: 2,
        content,
        fileHash: opts?.fileHash ?? "",
        segmentHash: createHash("sha256").update(filePath).digest("hex").slice(0, 32),
      },
    ]
  }
}

class FlakyEmbedder implements IEmbedder {
  readonly failFor = new Set<string>()

  async createEmbeddings(texts: string[]): Promise<{ embeddings: number[][] }> {
    for (const text of texts) {
      for (const needle of this.failFor) {
        if (text.includes(needle)) {
          throw new Error(`rate limit exceeded key sk-1234567890abcdefghijkl`)
        }
      }
    }
    return { embeddings: texts.map(() => [0.1, 0.2, 0.3, 0.4]) }
  }

  async validateConfiguration() {
    return { valid: true }
  }

  get embedderInfo() {
    return { name: "openai" as const }
  }
}

async function readMeta(dbPath: string): Promise<Record<string, string>> {
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath, { readConsistencyInterval: 0 })
  try {
    const table = await db.openTable("metadata")
    const rows = (await table.query().toArray()) as Array<{ key: string; value: string }>
    return Object.fromEntries(rows.map((row) => [row.key, String(row.value)]))
  } finally {
    await Promise.resolve(db.close())
  }
}

describe("live partial Standby search and watcher/rescan lifecycle (real LanceDB)", () => {
  test("search works on partial Standby, watcher/narrow scan keep metadata, full rescan heals", async () => {
    const dir = tempDir("kilo-partial-standby-")
    const workspace = path.join(dir, "ws")
    const cacheDir = path.join(dir, "cache")
    const lanceDir = path.join(dir, "lancedb")
    fs.mkdirSync(workspace, { recursive: true })
    // 20 files with 1 failing embed -> 5% failure rate enters partial branch on full scan.
    for (let i = 0; i < 20; i++) {
      const body = i === 19 ? "FLAKY_TOKEN export const v19 = 19\n" : `export const v${i} = ${i}\n`
      fs.writeFileSync(path.join(workspace, `f${String(i).padStart(2, "0")}.ts`), body)
    }

    const embedder = new FlakyEmbedder()
    embedder.failFor.add("FLAKY_TOKEN")

    const configManager = new CodeIndexConfigManager({
      enabled: true,
      embedderProvider: "openai",
      openAiKey: "sk-test",
      vectorStoreProvider: "lancedb",
      modelId: profile.modelId,
      modelDimension: profile.dimension,
      fileExtensions: [".ts"],
    })
    const store = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    stores.push(store)
    const cache = new CacheManager(cacheDir, workspace, profile)
    await cache.initialize()
    const scanner = new DirectoryScanner(embedder, store, new TestParser(), cache, ignore(), 1, 1)
    const watcher = new TestWatcher()
    const manager = new CodeIndexManager(workspace, cacheDir)
    const stateManager = (manager as unknown as { _stateManager: CodeIndexStateManager })._stateManager

    const orchestrator = new CodeIndexOrchestrator(
      configManager,
      stateManager,
      workspace,
      cache,
      store,
      scanner,
      watcher,
    )
    const searchService = new CodeIndexSearchService(configManager, stateManager, embedder, store)
    const internal = manager as unknown as Record<string, unknown>
    internal._configManager = configManager
    internal._orchestrator = orchestrator
    internal._searchService = searchService
    internal._cacheManager = cache

    // 1. First scan partially fails -> partial Standby Incomplete, incomplete metadata on disk.
    await orchestrator.startIndexing("manual")
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message.startsWith("Incomplete: 1 file(s)")).toBe(true)
    expect(watcher.collecting).toBe(true)
    expect(normalizeIndexingStatus(manager).state).toBe("Standby")
    expect(await store.getIndexingState()).toBe("partial")

    const initialMeta = await readMeta(store.databasePath)
    expect(initialMeta["indexing_complete"]).toBe("false")
    expect(initialMeta["incomplete_files"]).toBe("1")
    expect(initialMeta["last_scan_error"]?.length).toBeGreaterThan(0)
    expect(initialMeta["last_scan_error"]).not.toContain("sk-1234567890abcdefghijkl")

    // Partial hits are returned without throwing through manager.searchIndex (worker/engine search path).
    const partialHits = await manager.searchIndex("v")
    expect(partialHits.length).toBe(19)
    expect(partialHits.some((h) => h.payload?.filePath === "f19.ts")).toBe(false)

    // 2. Unrelated watcher batch must not flip to Indexed/Complete or alter incomplete metadata.
    watcher.onDidStartBatchProcessing.fire([path.join(workspace, "f00.ts")])
    watcher.onBatchProgressUpdate.fire({
      processedInBatch: 0,
      totalInBatch: 1,
      currentFile: path.join(workspace, "f00.ts"),
    })
    watcher.onBatchProgressUpdate.fire({
      processedInBatch: 1,
      totalInBatch: 1,
      currentFile: path.join(workspace, "f00.ts"),
    })
    watcher.onDidFinishBatchProcessing.fire({
      processedFiles: [{ path: path.join(workspace, "f00.ts"), status: "success" }],
    })
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 1, totalInBatch: 1 })
    watcher.onBatchProgressUpdate.fire({ processedInBatch: 0, totalInBatch: 0 })

    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message.startsWith("Incomplete:")).toBe(true)
    expect(normalizeIndexingStatus(manager).state).toBe("Standby")
    expect(watcher.collecting).toBe(true)
    const afterWatcherMeta = await readMeta(store.databasePath)
    expect(afterWatcherMeta["indexing_complete"]).toBe("false")
    expect(afterWatcherMeta["incomplete_files"]).toBe("1")
    expect((await manager.searchIndex("v")).length).toBe(19)

    // 3. Narrow incremental _runScan with 0 new failures still must not mark complete or clear flag.
    const realGetState = store.getIndexingState.bind(store)
    embedder.failFor.clear()
    store.getIndexingState = async () => "complete"
    await orchestrator.startIndexing("manual")
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message.startsWith("Incomplete:")).toBe(true)
    const afterNarrowMeta = await readMeta(store.databasePath)
    expect(afterNarrowMeta["indexing_complete"]).toBe("false")
    expect(afterNarrowMeta["incomplete_files"]).toBe("1")

    // 4. Explicit rescan on real partial store takes full/resuming path and heals complete metadata.
    store.getIndexingState = realGetState
    await orchestrator.startIndexing("manual")
    expect(orchestrator.state).toBe("Indexed")
    expect(normalizeIndexingStatus(manager).state).toBe("Complete")
    const healedMeta = await readMeta(store.databasePath)
    expect(healedMeta["indexing_complete"]).toBe("true")
    expect(healedMeta["incomplete_files"]).toBe("0")
    expect(healedMeta["last_scan_error"]).toBe("")
    expect(await store.getIndexingState()).toBe("complete")
    const healedHits = await manager.searchIndex("v")
    expect(healedHits.some((h) => h.payload?.filePath === "f19.ts")).toBe(true)

    // 5. Ordinary cancelled Standby still rejects search.
    orchestrator.cancelIndexing()
    expect(orchestrator.state).toBe("Standby")
    expect(stateManager.getCurrentStatus().message).toBe("Indexing cancelled.")
    await expect(manager.searchIndex("v")).rejects.toThrow("Code index is not ready for search. Current state: Standby")
  }, 30_000)
})
