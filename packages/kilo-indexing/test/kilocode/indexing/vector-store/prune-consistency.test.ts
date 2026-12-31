import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import ignore from "ignore"
import { CacheManager, computeCacheFilename } from "../../../../src/indexing/cache-manager"
import type { CodeBlock, ICodeParser } from "../../../../src/indexing/interfaces"
import { DirectoryScanner } from "../../../../src/indexing/processors/scanner"
import { loadLanceDB } from "../../../../src/indexing/vector-store/lancedb-loader"
import { LanceDBVectorStore } from "../../../../src/indexing/vector-store/lancedb-vector-store"
import {
  invalidateVectorDatabaseCache,
  maintainOfflineVectorDatabase,
  pruneVectorDatabase,
} from "../../../../src/indexing/vector-store/database-manager"

const profile = { provider: "openai", modelId: "prune-model", dimension: 2 } as const

const dirs: string[] = []
const stores: LanceDBVectorStore[] = []
const caches: CacheManager[] = []

afterEach(async () => {
  mock.restore()
  for (const cache of caches.splice(0)) await cache.flush().catch(() => undefined)
  for (const store of stores.splice(0)) await store.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  invalidateVectorDatabaseCache()
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function point(id: string, filePath: string) {
  return {
    id,
    vector: [0.1, 0.9],
    payload: {
      filePath,
      fileHash: `h-${id.slice(-4)}`,
      codeChunk: `export const x${id.slice(-4)} = 1`,
      startLine: 1,
      endLine: 1,
    },
  }
}

function uuidFor(i: number): string {
  return `12345678-1234-4234-8234-${String(i).padStart(12, "0")}`
}

async function vectorPaths(dbPath: string): Promise<string[]> {
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath, { readConsistencyInterval: 0 })
  try {
    const table = await db.openTable("vector")
    const rows = (await table.query().toArray()) as Array<{ filePath: string }>
    return rows.map((r) => String(r.filePath)).sort()
  } finally {
    await Promise.resolve(db.close())
  }
}

async function vectorIds(dbPath: string): Promise<string[]> {
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath, { readConsistencyInterval: 0 })
  try {
    const table = await db.openTable("vector")
    const rows = (await table.query().select(["id"]).toArray()) as Array<{ id: string }>
    return rows.map((r) => String(r.id))
  } finally {
    await Promise.resolve(db.close())
  }
}

function readJsonKeys(file: string): string[] {
  const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>
  return Object.keys(parsed).sort()
}

async function expectCacheMatchesRows(dbPath: string, cacheFile: string, unitDir: string): Promise<void> {
  const remaining = await vectorPaths(dbPath)
  const expectedKeys = remaining.map((rel) => path.resolve(unitDir, rel)).sort()
  expect(readJsonKeys(cacheFile)).toEqual(expectedKeys)
}

describe("vector prune and scanner idempotency consistency (real LanceDB)", () => {
  test("scanner upserts skipDelete:false prevent duplicate ids after cache loss and failed table.delete", async () => {
    const dir = tempDir("kilo-scan-idem-")
    const workspace = path.join(dir, "ws")
    const cacheDir = path.join(dir, "cache")
    fs.mkdirSync(workspace, { recursive: true })
    const filePath = path.join(workspace, "a.ts")
    fs.writeFileSync(filePath, "export const a = 1\nexport const b = 2\n")

    const store = new LanceDBVectorStore(workspace, profile.dimension, path.join(dir, "lancedb"), profile)
    stores.push(store)
    await store.initialize()
    const cache = new CacheManager(cacheDir, workspace, profile)
    caches.push(cache)
    await cache.initialize()

    const parser: ICodeParser = {
      async parseFile(fp, opts): Promise<CodeBlock[]> {
        return [1, 2].map((line) => ({
          file_path: fp,
          identifier: null,
          type: "definition.function",
          start_line: line,
          end_line: line,
          content: `export const b${line} = ${line}`,
          fileHash: opts?.fileHash ?? "",
          segmentHash: `${fp}:${line}`,
        }))
      },
    }
    const embedder = {
      async createEmbeddings(texts: string[]) {
        return { embeddings: texts.map(() => [0.2, 0.8]) }
      },
      async validateConfiguration() {
        return { valid: true }
      },
      embedderInfo: { name: "openai" as const },
    }
    const scanner = new DirectoryScanner(embedder, store, parser, cache, ignore(), 1, 1)
    const optionsSeen: Array<boolean | undefined> = []
    const origUpsert = store.upsertPoints.bind(store)
    spyOn(store, "upsertPoints").mockImplementation(async (points, opts) => {
      optionsSeen.push(opts?.skipDelete)
      return origUpsert(points, opts)
    })

    // 1. Initial index -> 2 rows with 2 distinct ids.
    const first = await scanner.scanDirectory(workspace)
    expect(first.failedEmbeddingFiles).toBe(0)
    const initialIds = await vectorIds(store.databasePath)
    expect(initialIds.length).toBe(2)
    expect(new Set(initialIds).size).toBe(2)
    expect(optionsSeen.every((v) => v === false)).toBe(true)

    // 2. Delete ONLY cache hash (orphan rows remain) and scan -> no duplicate ids, exact row count.
    optionsSeen.length = 0
    cache.deleteHash(filePath)
    await cache.flush()
    const second = await scanner.scanDirectory(workspace)
    expect(second.failedEmbeddingFiles).toBe(0)
    const afterLossIds = await vectorIds(store.databasePath)
    expect(afterLossIds.length).toBe(2)
    expect(new Set(afterLossIds).size).toBe(2)
    expect(optionsSeen.every((v) => v === false)).toBe(true)

    // 3. Simulate failure on table.delete once -> rows remain consistent, failed hash uncached, retry has zero duplicates.
    cache.deleteHash(filePath)
    await cache.flush()
    const tbl = await (store as unknown as { getTable(): Promise<unknown> }).getTable()
    const origTableDelete = (Object.getPrototypeOf(tbl) as { delete: (this: unknown, s: string) => Promise<unknown> })
      .delete
    let failIdDelete = true
    spyOn(tbl as { delete: (sql: string) => Promise<unknown> }, "delete").mockImplementation(function (
      this: unknown,
      sql: string,
    ) {
      if (failIdDelete && sql.startsWith("id IN (")) {
        failIdDelete = false
        return Promise.reject(new Error("simulated transient table.delete failure"))
      }
      return origTableDelete.call(this, sql)
    })

    const failedScan = await scanner.scanDirectory(workspace)
    expect(failedScan.failedEmbeddingFiles).toBe(1)
    expect(cache.getHash(filePath)).toBeUndefined()
    const afterFailIds = await vectorIds(store.databasePath)
    expect(afterFailIds.length).toBe(2)
    expect(new Set(afterFailIds).size).toBe(2)

    const retryScan = await scanner.scanDirectory(workspace)
    expect(retryScan.failedEmbeddingFiles).toBe(0)
    const retryIds = await vectorIds(store.databasePath)
    expect(retryIds.length).toBe(2)
    expect(new Set(retryIds).size).toBe(2)
    expect(cache.getHash(filePath)).toBeDefined()
  })

  test("live maintainTables deletes rows before cache keys and keeps cache consistent on delete failure", async () => {
    const dir = tempDir("kilo-live-prune-cons-")
    const workspace = path.join(dir, "ws")
    const cacheDir = path.join(dir, "cache")
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, "keep.ts"), "export const keep = 1\n")

    const store = new LanceDBVectorStore(workspace, profile.dimension, path.join(dir, "lancedb"), profile)
    stores.push(store)
    await store.initialize()
    const cache = new CacheManager(cacheDir, workspace, profile)
    caches.push(cache)
    await cache.initialize()
    const cacheFile = path.join(cacheDir, computeCacheFilename(workspace, profile))

    await store.upsertPoints([
      point("aaaaaaaa-0000-4000-8000-000000000001", "gone.ts"),
      point("aaaaaaaa-0000-4000-8000-000000000002", "keep.ts"),
    ])
    await store.markIndexingComplete()
    const keepAbs = path.resolve(workspace, "keep.ts")
    const staleAbs = path.resolve(workspace, "gone.ts")
    cache.updateHash(keepAbs, "h-keep")
    cache.updateHash(staleAbs, "h-gone")
    await cache.flush()

    const tbl = await (store as unknown as { getTable(): Promise<unknown> }).getTable()
    const origTableDelete = (Object.getPrototypeOf(tbl) as { delete: (this: unknown, s: string) => Promise<unknown> })
      .delete
    let failDelete = true
    spyOn(tbl as { delete: (sql: string) => Promise<unknown> }, "delete").mockImplementation(function (
      this: unknown,
      sql: string,
    ) {
      if (failDelete && sql.includes("`filePath`")) {
        return Promise.reject(new Error("simulated prune table.delete failure"))
      }
      return origTableDelete.call(this, sql)
    })

    const events: string[] = []
    await expect(
      store.maintainTables({
        prune: true,
        compact: false,
        unitDir: workspace,
        syncCacheKey: (abs) => {
          events.push(`cache:${path.basename(abs)}`)
          cache.deleteHash(abs)
        },
        flushCache: async () => {
          await cache.flush()
          events.push("flush")
        },
      }),
    ).rejects.toThrow("simulated prune table.delete failure")
    expect(events).toEqual([])
    expect(cache.getHash(staleAbs)).toBe("h-gone")
    await cache.flush()
    expect(readJsonKeys(cacheFile)).toEqual([staleAbs, keepAbs].sort())
    expect(await vectorPaths(store.databasePath)).toEqual(["gone.ts", "keep.ts"])

    // Retry succeeds: cache key removed only after row delete and flushed immediately.
    failDelete = false
    events.length = 0
    const res = await store.maintainTables({
      prune: true,
      compact: false,
      unitDir: workspace,
      syncCacheKey: (abs) => {
        events.push(`cache:${path.basename(abs)}`)
        cache.deleteHash(abs)
      },
      flushCache: async () => {
        await cache.flush()
        events.push("flush")
      },
    })
    expect(res.skipped).toBeUndefined()
    expect(res.removedFiles).toBe(1)
    expect(events).toEqual(["cache:gone.ts", "flush"])
    expect(readJsonKeys(cacheFile)).toEqual([keepAbs])
    expect(await vectorPaths(store.databasePath)).toEqual(["keep.ts"])
  })

  test("live maintainTables stops before next chunk and compact on mid-prune scan-start cancel, persisting done chunks", async () => {
    const dir = tempDir("kilo-live-prune-cancel-")
    const workspace = path.join(dir, "ws")
    const cacheDir = path.join(dir, "cache")
    fs.mkdirSync(workspace, { recursive: true })

    const store = new LanceDBVectorStore(workspace, profile.dimension, path.join(dir, "lancedb"), profile)
    stores.push(store)
    await store.initialize()
    const cache = new CacheManager(cacheDir, workspace, profile)
    caches.push(cache)
    await cache.initialize()
    const cacheFile = path.join(cacheDir, computeCacheFilename(workspace, profile))

    const rows = Array.from({ length: 205 }, (_, i) => point(uuidFor(i), `gone${String(i).padStart(3, "0")}.ts`))
    await store.upsertPoints(rows)
    await store.markIndexingComplete()
    for (let i = 0; i < 205; i++) {
      const rel = `gone${String(i).padStart(3, "0")}.ts`
      cache.updateHash(path.resolve(workspace, rel), `h-${i}`)
    }
    await cache.flush()

    const tbl = await (store as unknown as { getTable(): Promise<unknown> }).getTable()
    const origOptimize = (Object.getPrototypeOf(tbl) as { optimize: (this: unknown, o: unknown) => Promise<unknown> })
      .optimize
    const optimizeSpy = spyOn(tbl as { optimize: (o: unknown) => Promise<unknown> }, "optimize").mockImplementation(
      function (this: unknown, o: unknown) {
        return origOptimize.call(this, o)
      },
    )

    // Simulates live.manager.isScanInProgress() becoming true right after chunk 0 is deleted.
    let scanStarted = false
    const res = await store.maintainTables({
      prune: true,
      compact: true,
      unitDir: workspace,
      isCancelled: () => scanStarted,
      syncCacheKey: (abs) => {
        cache.deleteHash(abs)
        scanStarted = true
      },
      flushCache: () => cache.flush(),
    })

    expect(res.skipped).toBe("cancelled")
    expect(res.removedFiles).toBe(200)
    expect(res.removedChunks).toBe(200)
    expect(optimizeSpy).not.toHaveBeenCalled()
    await expectCacheMatchesRows(store.databasePath, cacheFile, workspace)
    expect((await vectorPaths(store.databasePath)).length).toBe(5)
  })

  test("maintainOfflineVectorDatabase persists deleted chunks' cache cleanup before cancelling and returns accurate counts", async () => {
    const dir = tempDir("kilo-offline-prune-cancel-")
    const workspace = path.join(dir, "ws")
    fs.mkdirSync(workspace, { recursive: true })

    const store = new LanceDBVectorStore(workspace, profile.dimension, path.join(dir, "lancedb"), profile)
    stores.push(store)
    await store.initialize()
    const rows = Array.from({ length: 205 }, (_, i) => point(uuidFor(1000 + i), `gone${String(i).padStart(3, "0")}.ts`))
    await store.upsertPoints(rows)
    await store.markIndexingComplete()
    const dbPath = store.databasePath
    await store.close()

    const cachePath = path.join(dir, "offline-cache.json")
    const initialCache: Record<string, string> = {}
    for (let i = 0; i < 205; i++) {
      const rel = `gone${String(i).padStart(3, "0")}.ts`
      initialCache[path.resolve(workspace, rel)] = `h-${i}`
    }
    fs.writeFileSync(cachePath, JSON.stringify(initialCache))

    const lancedb = await loadLanceDB()
    const tmpDb = await lancedb.connect(dbPath)
    const tmpTable = await tmpDb.openTable("vector")
    const proto = Object.getPrototypeOf(tmpTable) as { delete: (sql: string) => Promise<unknown> }
    await Promise.resolve(tmpDb.close())

    const origProtoDelete = proto.delete
    let deletedChunks = 0
    const delSpy = spyOn(proto, "delete").mockImplementation(async function (this: unknown, sql: string) {
      const out = await origProtoDelete.call(this, sql)
      if (sql.includes("`filePath`")) deletedChunks += 1
      return out
    })

    let res: Awaited<ReturnType<typeof maintainOfflineVectorDatabase>>
    try {
      res = await maintainOfflineVectorDatabase({
        dbPath,
        unitDir: workspace,
        cachePath,
        prune: true,
        compact: true,
        retentionMs: 0,
        isCancelled: () => deletedChunks >= 1,
      })
    } finally {
      delSpy.mockRestore()
    }

    expect(res.skipped).toBe("cancelled")
    expect(res.removedFiles).toBe(200)
    expect(res.removedChunks).toBe(200)
    await expectCacheMatchesRows(dbPath, cachePath, workspace)
    expect((await vectorPaths(dbPath)).length).toBe(5)
    expect(fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)
  })

  test("maintainOfflineVectorDatabase table.delete failure on chunk 2 never drops failed chunk's cache keys", async () => {
    const dir = tempDir("kilo-offline-prune-fail-")
    const workspace = path.join(dir, "ws")
    fs.mkdirSync(workspace, { recursive: true })

    const store = new LanceDBVectorStore(workspace, profile.dimension, path.join(dir, "lancedb"), profile)
    stores.push(store)
    await store.initialize()
    const rows = Array.from({ length: 205 }, (_, i) => point(uuidFor(2000 + i), `gone${String(i).padStart(3, "0")}.ts`))
    await store.upsertPoints(rows)
    await store.markIndexingComplete()
    const dbPath = store.databasePath
    await store.close()

    const cachePath = path.join(dir, "offline-cache-fail.json")
    const initialCache: Record<string, string> = {}
    for (let i = 0; i < 205; i++) {
      const rel = `gone${String(i).padStart(3, "0")}.ts`
      initialCache[path.resolve(workspace, rel)] = `h-${i}`
    }
    fs.writeFileSync(cachePath, JSON.stringify(initialCache))

    const lancedb = await loadLanceDB()
    const tmpDb = await lancedb.connect(dbPath)
    const tmpTable = await tmpDb.openTable("vector")
    const proto = Object.getPrototypeOf(tmpTable) as { delete: (sql: string) => Promise<unknown> }
    await Promise.resolve(tmpDb.close())

    const origProtoDelete = proto.delete
    let vecDeletes = 0
    const delSpy = spyOn(proto, "delete").mockImplementation(function (this: unknown, sql: string) {
      if (sql.includes("`filePath`")) {
        vecDeletes += 1
        if (vecDeletes === 2) {
          return Promise.reject(new Error("simulated offline chunk 2 table.delete failure"))
        }
      }
      return origProtoDelete.call(this, sql)
    })

    try {
      await expect(
        maintainOfflineVectorDatabase({
          dbPath,
          unitDir: workspace,
          cachePath,
          prune: true,
          compact: true,
          retentionMs: 0,
        }),
      ).rejects.toThrow("simulated offline chunk 2 table.delete failure")
    } finally {
      delSpy.mockRestore()
    }

    // Chunk 1 (200 rows) deleted and cache persisted; chunk 2 (5 rows) failed delete -> its 5 keys remain.
    expect(vecDeletes).toBe(2)
    expect((await vectorPaths(dbPath)).length).toBe(5)
    await expectCacheMatchesRows(dbPath, cachePath, workspace)
  })

  test("legacy pruneVectorDatabase deletes rows before cache keys and keeps failed chunk cache keys on error", async () => {
    const dir = tempDir("kilo-legacy-prune-cons-")
    const workspace = path.join(dir, "ws")
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, "keep.ts"), "export const keep = 1\n")

    const store = new LanceDBVectorStore(workspace, profile.dimension, path.join(dir, "lancedb"), profile)
    stores.push(store)
    await store.initialize()
    await store.upsertPoints([
      point("bbbbbbbb-0000-4000-8000-000000000001", "stale1.ts"),
      point("bbbbbbbb-0000-4000-8000-000000000002", "stale2.ts"),
      point("bbbbbbbb-0000-4000-8000-000000000003", "keep.ts"),
    ])
    await store.markIndexingComplete()
    const dbPath = store.databasePath
    await store.close()

    const cachePath = path.join(dir, "legacy-cache.json")
    const keepAbs = path.resolve(workspace, "keep.ts")
    const staleAbs = [path.resolve(workspace, "stale1.ts"), path.resolve(workspace, "stale2.ts")]
    fs.writeFileSync(cachePath, JSON.stringify({ [keepAbs]: "k", [staleAbs[0]!]: "s1", [staleAbs[1]!]: "s2" }))

    const lancedb = await loadLanceDB()
    const tmpDb = await lancedb.connect(dbPath)
    const tmpTable = await tmpDb.openTable("vector")
    const proto = Object.getPrototypeOf(tmpTable) as { delete: (sql: string) => Promise<unknown> }
    await Promise.resolve(tmpDb.close())

    const origProtoDelete = proto.delete
    let failStale = true
    const delSpy = spyOn(proto, "delete").mockImplementation(function (this: unknown, sql: string) {
      if (failStale && sql.includes("stale1.ts")) {
        return Promise.reject(new Error("simulated legacy prune delete failure"))
      }
      return origProtoDelete.call(this, sql)
    })

    await expect(pruneVectorDatabase({ dbPath, cachePath, unitDir: workspace })).rejects.toThrow(
      "simulated legacy prune delete failure",
    )
    expect(readJsonKeys(cachePath)).toEqual([...staleAbs, keepAbs].sort())
    expect(await vectorPaths(dbPath)).toEqual(["keep.ts", "stale1.ts", "stale2.ts"])

    failStale = false
    delSpy.mockRestore()
    const pruned = await pruneVectorDatabase({ dbPath, cachePath, unitDir: workspace })
    expect(pruned.removedFiles).toBe(2)
    expect(pruned.removedChunks).toBe(2)
    expect(readJsonKeys(cachePath)).toEqual([keepAbs])
    expect(await vectorPaths(dbPath)).toEqual(["keep.ts"])
  })
})
