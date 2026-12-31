import { createHash } from "crypto"
import { mkdir, mkdtemp, rm } from "fs/promises"
import ignore from "ignore"
import { tmpdir } from "os"
import { join } from "path"
import { describe, expect, test } from "bun:test"
import { CacheManager } from "../../../../src/indexing/cache-manager"
import type {
  CodeBlock,
  ICodeParser,
  IEmbedder,
  IndexingTelemetryEvent,
  IVectorStore,
  PointStruct,
  VectorStoreSearchResult,
} from "../../../../src/indexing/interfaces"
import { loadIgnore } from "../../../../src/indexing/shared/load-ignore"
import { DirectoryScanner } from "../../../../src/indexing/processors/scanner"

class Emb implements IEmbedder {
  public async createEmbeddings(texts: string[]): Promise<{ embeddings: number[][] }> {
    return {
      embeddings: texts.map(() => [0.1]),
    }
  }

  public async validateConfiguration(): Promise<{ valid: boolean; error?: string }> {
    return { valid: true }
  }

  public get embedderInfo() {
    return { name: "openai" as const }
  }
}

class Parser implements ICodeParser {
  public async parseFile(
    filePath: string,
    options?: {
      minBlockLines?: number
      maxBlockLines?: number
      content?: string
      fileHash?: string
    },
  ): Promise<CodeBlock[]> {
    return [
      {
        file_path: filePath,
        identifier: null,
        type: "definition.function",
        start_line: 1,
        end_line: 1,
        content: "export const x = 1",
        fileHash: options?.fileHash ?? "",
        segmentHash: `${filePath}:1:1`,
      },
    ]
  }
}

class ManyParser implements ICodeParser {
  public async parseFile(
    filePath: string,
    options?: {
      minBlockLines?: number
      maxBlockLines?: number
      content?: string
      fileHash?: string
    },
  ): Promise<CodeBlock[]> {
    return [
      {
        file_path: filePath,
        identifier: null,
        type: "definition.function",
        start_line: 1,
        end_line: 1,
        content: "export const a = 1",
        fileHash: options?.fileHash ?? "",
        segmentHash: `${filePath}:1:1`,
      },
      {
        file_path: filePath,
        identifier: null,
        type: "definition.function",
        start_line: 2,
        end_line: 2,
        content: "export const b = 2",
        fileHash: options?.fileHash ?? "",
        segmentHash: `${filePath}:2:2`,
      },
      {
        file_path: filePath,
        identifier: null,
        type: "definition.function",
        start_line: 3,
        end_line: 3,
        content: "export const c = 3",
        fileHash: options?.fileHash ?? "",
        segmentHash: `${filePath}:3:3`,
      },
    ]
  }
}

class Store implements IVectorStore {
  public multi: string[][] = []
  public points = 0

  public async initialize(): Promise<boolean> {
    return false
  }

  public async upsertPoints(points: PointStruct[]): Promise<void> {
    this.points += points.length
  }

  public async search(
    _queryVector: number[],
    _directoryPrefix?: string,
    _minScore?: number,
    _maxResults?: number,
  ): Promise<VectorStoreSearchResult[]> {
    return []
  }

  public async deletePointsByFilePath(_filePath: string): Promise<void> {}

  public async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
    this.multi.push(filePaths)
  }

  public async clearCollection(): Promise<void> {}

  public async deleteCollection(): Promise<void> {}

  public async collectionExists(): Promise<boolean> {
    return true
  }

  public async hasIndexedData(): Promise<boolean> {
    return false
  }

  public async markIndexingComplete(): Promise<void> {}

  public async markIndexingIncomplete(): Promise<void> {}
}

class FailStore extends Store {
  private calls = 0

  public override async upsertPoints(points: PointStruct[]): Promise<void> {
    this.calls++
    if (this.calls === 2) {
      throw new Error("upsert failed")
    }
    await super.upsertPoints(points)
  }
}

class RetryStore extends Store {
  private calls = 0

  public override async upsertPoints(points: PointStruct[]): Promise<void> {
    this.calls += 1
    if (this.calls === 1) {
      throw new Error("temporary upsert failure for /tmp/retry/path.ts")
    }
    await super.upsertPoints(points)
  }
}

describe("DirectoryScanner", () => {
  test("uses seeded baseline hashes to index only worktree changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const same = join(root, "same.ts")
    const changed = join(root, "changed.ts")
    const added = join(root, "added.ts")
    const deleted = join(root, "deleted.ts")
    const sameContent = "export const same = 1\n"
    const changedContent = "export const changed = 2\n"

    await Bun.write(same, sameContent)
    await Bun.write(changed, changedContent)
    await Bun.write(added, "export const added = 1\n")

    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()
    cache.seedHashes({
      [same]: createHash("sha256").update(sameContent).digest("hex"),
      [changed]: "baseline-changed",
      [deleted]: "baseline-deleted",
    })

    const store = new Store()
    const scan = new DirectoryScanner(new Emb(), store, new Parser(), cache, ignore(), 1, 1)
    const result = await scan.scanDirectory(root)

    expect(result.stats.processed).toBe(2)
    expect(store.points).toBe(2)
    expect(cache.getHash(same)).toBe(createHash("sha256").update(sameContent).digest("hex"))
    expect(cache.getHash(changed)).toBe(createHash("sha256").update(changedContent).digest("hex"))
    expect(cache.getHash(added)).toBeDefined()
    expect(cache.getHash(deleted)).toBeUndefined()
  })

  test("keeps file metadata when threshold flush is triggered by that file", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const file = join(root, "main.ts")
    const content = "export const value = 2\n"
    await Bun.write(file, content)

    const hash = createHash("sha256").update(content).digest("hex")
    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()
    cache.updateHash(file, "old-hash")

    const emb = new Emb()
    const parser = new Parser()
    const store = new Store()
    const scan = new DirectoryScanner(emb, store, parser, cache, ignore(), 1, 1)

    const result = await scan.scanDirectory(root)

    expect(result.stats.processed).toBe(1)
    expect(store.points).toBe(1)
    expect(store.multi).toEqual([[file]])
    expect(cache.getHash(file)).toBe(hash)
  })

  test("does not mark hash current when a later batch fails for the same file", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const file = join(root, "main.ts")
    const content = "export const value = 2\n"
    await Bun.write(file, content)

    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()
    cache.updateHash(file, "old-hash")

    const emb = new Emb()
    const parser = new ManyParser()
    const store = new FailStore()
    const scan = new DirectoryScanner(emb, store, parser, cache, ignore(), 2, 1)

    await scan.scanDirectory(root)

    expect(cache.getHash(file)).toBe("old-hash")
  })

  test("emits candidate counts for scan telemetry", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const file = join(root, "main.ts")
    await Bun.write(file, "export const value = 2\n")

    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()

    const events: IndexingTelemetryEvent[] = []
    const scan = new DirectoryScanner(
      new Emb(),
      new Store(),
      new Parser(),
      cache,
      ignore(),
      1,
      1,
      (event) => events.push(event),
      {
        provider: "openai",
        vectorStore: "lancedb",
        modelId: "text-embedding-3-small",
      },
    )

    await scan.scanDirectory(root, undefined, undefined, undefined, "full")

    const count = events.find((event) => event.type === "file_count")
    expect(count).toBeDefined()
    expect(count?.type).toBe("file_count")
    expect(count?.mode).toBe("full")
    expect(count?.source).toBe("scan")
    expect(count?.candidate).toBe(1)
  })

  test("skips files matched by .kilocodeignore during full scans", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const blocked = join(root, "blocked.ts")
    const open = join(root, "open.ts")

    await Bun.write(join(root, ".kilocodeignore"), "blocked.ts\n")
    await Bun.write(blocked, "export const blocked = 1\n")
    await Bun.write(open, "export const open = 1\n")

    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()

    const scan = new DirectoryScanner(new Emb(), new Store(), new Parser(), cache, await loadIgnore(root), 1, 1)
    const result = await scan.scanDirectory(root)

    expect(result.stats.processed).toBe(1)
    expect(cache.getHash(blocked)).toBeUndefined()
    expect(cache.getHash(open)).toBeDefined()
  })

  test("uses a configured extension allowlist and removes excluded cached files", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const custom = join(root, "main.custom")
    const excluded = join(root, "main.ts")
    await Bun.write(custom, "custom source content\n")
    await Bun.write(excluded, "export const excluded = 1\n")

    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()
    cache.updateHash(excluded, "old-hash")
    const scan = new DirectoryScanner(
      new Emb(),
      new Store(),
      new Parser(),
      cache,
      ignore(),
      1,
      1,
      undefined,
      undefined,
      [".custom"],
    )

    const result = await scan.scanDirectory(root)

    expect(result.stats.processed).toBe(1)
    expect(cache.getHash(custom)).toBeDefined()
    expect(cache.getHash(excluded)).toBeUndefined()
  })

  test("skips binary files admitted by a custom extension", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const file = join(root, "data.custom")
    await Bun.write(file, new Uint8Array([0, 1, 2, 3]))
    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()
    const scan = new DirectoryScanner(
      new Emb(),
      new Store(),
      new Parser(),
      cache,
      ignore(),
      1,
      1,
      undefined,
      undefined,
      [".custom"],
    )

    const result = await scan.scanDirectory(root)

    expect(result.stats).toEqual({ processed: 0, skipped: 1 })
    expect(cache.getHash(file)).toBeUndefined()
  })

  test("skips files matched by nested .kilocodeignore during full scans", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    try {
      const dir = join(root, "pkg")
      const blocked = join(dir, "blocked.ts")
      const open = join(dir, "open.ts")

      await mkdir(dir, { recursive: true })
      await Bun.write(join(dir, ".kilocodeignore"), "blocked.ts\n")
      await Bun.write(blocked, "export const blocked = 1\n")
      await Bun.write(open, "export const open = 1\n")

      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()

      const scan = new DirectoryScanner(new Emb(), new Store(), new Parser(), cache, await loadIgnore(root), 1, 1)
      const result = await scan.scanDirectory(root)

      expect(result.stats.processed).toBe(1)
      expect(cache.getHash(blocked)).toBeUndefined()
      expect(cache.getHash(open)).toBeDefined()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  test("emits retry telemetry for transient batch failures", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    const file = join(root, "main.ts")
    await Bun.write(file, "export const value = 2\n")

    const cache = new CacheManager(cacheDir, root)
    await cache.initialize()

    const events: IndexingTelemetryEvent[] = []
    const scan = new DirectoryScanner(
      new Emb(),
      new RetryStore(),
      new Parser(),
      cache,
      ignore(),
      1,
      2,
      (event) => events.push(event),
      {
        provider: "openai",
        vectorStore: "lancedb",
        modelId: "text-embedding-3-small",
      },
    )

    await scan.scanDirectory(root, undefined, undefined, undefined, "full")

    const retry = events.find((event) => event.type === "batch_retry")
    expect(retry).toBeDefined()
    expect(retry?.type).toBe("batch_retry")
    expect(retry?.source).toBe("scan")
    expect(retry?.attempt).toBe(1)
    expect(retry?.maxRetries).toBe(2)
    expect(retry?.error).toContain("[REDACTED_PATH]")
  })

  test("keeps capitalized source folders that match ignored dirs case-insensitively", async () => {
    // The anchored ignore globs (e.g. **/build/**) must match case-sensitively
    // like FileIgnore.match() does: on glob platforms with a nocase default
    // (macOS, Windows), they would prune valid sources such as src/Build/Main.ts.
    // Only the capitalized dirs exist, so this works on case-insensitive volumes
    // too and catches a regression on the platform where it actually occurs.
    const root = await mkdtemp(join(tmpdir(), "scanner-test-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-cache-"))
    try {
      const kept = join(root, "src", "Build", "Main.ts")
      const keptTarget = join(root, "src", "Target", "Main.ts")
      const keptDesktop = join(root, "Desktop", "App.ts")
      const pruned = join(root, "build", "gen.ts")
      const prunedNested = join(root, "pkg", "build", "gen.ts")

      await mkdir(join(root, "src", "Build"), { recursive: true })
      await mkdir(join(root, "src", "Target"), { recursive: true })
      await mkdir(join(root, "Desktop"), { recursive: true })
      await mkdir(join(root, "build"), { recursive: true })
      await mkdir(join(root, "pkg", "build"), { recursive: true })
      await Bun.write(kept, "export const kept = 1\n")
      await Bun.write(keptTarget, "export const keptTarget = 1\n")
      await Bun.write(keptDesktop, "export const keptDesktop = 1\n")
      await Bun.write(pruned, "export const pruned = 1\n")
      await Bun.write(prunedNested, "export const prunedNested = 1\n")

      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()

      const scan = new DirectoryScanner(new Emb(), new Store(), new Parser(), cache, ignore(), 1, 1)
      const result = await scan.scanDirectory(root)

      expect(result.stats.processed).toBe(3)
      expect(cache.getHash(kept)).toBeDefined()
      expect(cache.getHash(keptTarget)).toBeDefined()
      expect(cache.getHash(keptDesktop)).toBeDefined()
      expect(cache.getHash(pruned)).toBeUndefined()
      expect(cache.getHash(prunedNested)).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  test("checkpoints completed files on cancel and cleans orphan chunks when resuming", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-resume-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-resume-cache-"))
    try {
      const fileA = join(root, "a.ts")
      const fileB = join(root, "b.ts")
      await Bun.write(fileA, "export const a = 1\n")
      await Bun.write(fileB, "export const b = 2\n")

      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()

      const store = new Store()
      let batchCalls = 0
      const scanRef: { current?: DirectoryScanner } = {}
      class CancelAfterFirstBatchEmb extends Emb {
        override async createEmbeddings(texts: string[]): Promise<{ embeddings: number[][] }> {
          batchCalls += 1
          if (batchCalls === 2) {
            scanRef.current?.cancel()
          }
          return super.createEmbeddings(texts)
        }
      }

      // batchSegmentThreshold = 1 so each file's block triggers its own batch;
      // ManyParser produces 3 blocks per file, so cancelling during batch 2 leaves
      // fileB incomplete (or only whichever file didn't finish all batches).
      const parser = new Parser()
      const scan1 = new DirectoryScanner(new CancelAfterFirstBatchEmb(), store, parser, cache, ignore(), 1, 1)
      scanRef.current = scan1
      await scan1.scanDirectory(root, undefined, undefined, undefined, "full", { fresh: true })

      const savedAfterCancel = Object.keys(cache.getAllHashes())
      expect(savedAfterCancel).toHaveLength(1)
      const uncachedFile = savedAfterCancel[0] === fileA ? fileB : fileA

      // Reopen cache from disk to confirm flush persisted checkpointed hashes.
      const reloaded = new CacheManager(cacheDir, root)
      await reloaded.initialize()
      expect(reloaded.getHash(savedAfterCancel[0]!)).toBeDefined()
      expect(reloaded.getHash(uncachedFile)).toBeUndefined()

      // Resume scan: skips already-cached file, deletes potential orphans for uncached file before upserting.
      const resumeStore = new Store()
      const scan2 = new DirectoryScanner(new Emb(), resumeStore, parser, reloaded, ignore(), 1, 1)
      const res = await scan2.scanDirectory(root, undefined, undefined, undefined, "full", { resume: true })

      expect(res.stats.skipped).toBe(1)
      expect(res.stats.processed).toBe(1)
      expect(resumeStore.multi).toEqual([[uncachedFile]])
      expect(reloaded.getHash(fileA)).toBeDefined()
      expect(reloaded.getHash(fileB)).toBeDefined()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  test("checkpoints healthy files even when another file's batch fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-partial-fail-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-partial-fail-cache-"))
    try {
      const fileA = join(root, "a.ts")
      const fileB = join(root, "b.ts")
      await Bun.write(fileA, "export const a = 1\n")
      await Bun.write(fileB, "export const b = 2\n")

      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()

      const store = new FailStore()
      const scan = new DirectoryScanner(new Emb(), store, new Parser(), cache, ignore(), 1, 1)
      await scan.scanDirectory(root)

      const cached = Object.keys(cache.getAllHashes())
      expect(cached).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  test("batched resume orphan sweep only deletes uncached files actually present in the vector store", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-resume-sweep-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-resume-sweep-cache-"))
    try {
      const cachedFile = join(root, "cached.ts")
      const partialOrphan = join(root, "orphan.ts")
      const untouched1 = join(root, "fresh1.ts")
      const untouched2 = join(root, "fresh2.ts")
      await Bun.write(cachedFile, "export const c = 1\n")
      await Bun.write(partialOrphan, "export const o = 2\n")
      await Bun.write(untouched1, "export const f1 = 3\n")
      await Bun.write(untouched2, "export const f2 = 4\n")

      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()
      const { createHash } = await import("crypto")
      cache.updateHash(cachedFile, createHash("sha256").update("export const c = 1\n").digest("hex"))

      class IndexedPathsStore extends Store {
        async getIndexedFilePaths(): Promise<Set<string>> {
          return new Set(["cached.ts", "orphan.ts"])
        }
      }

      const store = new IndexedPathsStore()
      const scan = new DirectoryScanner(new Emb(), store, new Parser(), cache, ignore(), 10, 1)
      const res = await scan.scanDirectory(root, undefined, undefined, undefined, "full", { resume: true })

      expect(res.stats.skipped).toBe(1)
      expect(res.stats.processed).toBe(3)
      // Only the genuine partial orphan triggered a delete; untouched1 & untouched2 did not create extra delete commits.
      expect(store.multi).toEqual([[partialOrphan]])
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  test("counts failed embedding files once per file and excludes parse and zero-block files", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-failed-count-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-failed-count-cache-"))
    try {
      await Bun.write(join(root, "fail.ts"), "fail content\n")
      await Bun.write(join(root, "ok.ts"), "ok content\n")
      await Bun.write(join(root, "zero.ts"), "zero content\n")
      await Bun.write(join(root, "broken.ts"), "broken content\n")

      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()

      const block = (fp: string, text: string, i: number): CodeBlock => ({
        file_path: fp,
        identifier: null,
        type: "definition.function",
        start_line: i + 1,
        end_line: i + 1,
        content: text,
        fileHash: "",
        segmentHash: `${fp}:${i}`,
      })
      const parser: ICodeParser = {
        async parseFile(filePath) {
          if (filePath.endsWith("fail.ts")) {
            // 4 blocks with threshold 1 -> four separate failing batches for this file -> must count ONCE.
            return Array.from({ length: 4 }, (_, i) => block(filePath, `fail-chunk-${i}`, i))
          }
          if (filePath.endsWith("broken.ts")) throw new Error("syntax parse failure")
          if (filePath.endsWith("zero.ts")) return []
          return [block(filePath, "healthy-chunk", 0)]
        },
      }

      let failBatches = 0
      class TokenFailStore extends Store {
        override async upsertPoints(points: PointStruct[]): Promise<void> {
          if (points.some((p) => p.payload.codeChunk.includes("fail-chunk"))) {
            failBatches++
            throw new Error("Bearer supersecrettoken999999 embedding service unavailable")
          }
          await super.upsertPoints(points)
        }
      }
      const store = new TokenFailStore()
      const scan = new DirectoryScanner(new Emb(), store, parser, cache, ignore(), 1, 1)
      const onError = (err: Error) => {
        expect(err).toBeInstanceOf(Error)
      }
      const result = await scan.scanDirectory(root, onError)

      expect(failBatches).toBe(4)
      expect(result.failedEmbeddingFiles).toBe(1)
      expect(result.firstEmbeddingError).toBeDefined()
      expect(result.firstEmbeddingError!.length).toBeLessThanOrEqual(300)
      expect(result.firstEmbeddingError).not.toContain("supersecrettoken999999")

      const failFile = join(root, "fail.ts")
      const okFile = join(root, "ok.ts")
      const zeroFile = join(root, "zero.ts")
      expect(cache.getHash(failFile)).toBeUndefined()
      expect(cache.getHash(okFile)).toBeDefined()
      expect(cache.getHash(zeroFile)).toBeDefined()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  test("always upserts with skipDelete:false so missing cache hash never duplicates deterministic IDs", async () => {
    const root = await mkdtemp(join(tmpdir(), "scanner-idem-root-"))
    const cacheDir = await mkdtemp(join(tmpdir(), "scanner-idem-cache-"))
    try {
      const file = join(root, "a.ts")
      await Bun.write(file, "export const a = 1\n")
      const cache = new CacheManager(cacheDir, root)
      await cache.initialize()

      const rows = new Map<string, PointStruct>()
      const seenOpts: Array<boolean | undefined> = []
      let failUpsertOnce = true
      const store = new Store()
      store.upsertPoints = async (points: PointStruct[], opts?: { skipDelete?: boolean }) => {
        seenOpts.push(opts?.skipDelete)
        if (failUpsertOnce) {
          failUpsertOnce = false
          throw new Error("transient upsert failure after table.delete check")
        }
        if (opts?.skipDelete !== true) {
          for (const p of points) rows.delete(p.id)
        }
        for (const p of points) rows.set(p.id, p)
      }

      const scan = new DirectoryScanner(new Emb(), store, new Parser(), cache, ignore(), 1, 3)
      // Seed existing rows and run scan with NO cache hash (orphan rows already in table).
      await scan.scanDirectory(root)
      expect(rows.size).toBe(1)
      expect(seenOpts.every((v) => v === false)).toBe(true)
      expect(cache.getHash(file)).toBeDefined()

      // Drop ONLY cache hash (rows stay in vector table), rescan -> still 1 row / 1 distinct id.
      seenOpts.length = 0
      cache.deleteHash(file)
      await cache.flush()
      await scan.scanDirectory(root)
      expect(rows.size).toBe(1)
      expect(seenOpts.length).toBeGreaterThan(0)
      expect(seenOpts.every((v) => v === false)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cacheDir, { recursive: true, force: true })
    }
  })
})
