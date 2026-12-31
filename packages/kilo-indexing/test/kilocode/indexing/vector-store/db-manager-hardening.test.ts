import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import fs from "fs"
import fsp from "fs/promises"
import os from "os"
import path from "path"
import * as lanceLoader from "../../../../src/indexing/vector-store/lancedb-loader"
import {
  LanceDBVectorStore,
  canonicalDbPath,
  computeLanceDBName,
  searchLanceDbStoreReadOnly,
  withNativeLock,
} from "../../../../src/indexing/vector-store/lancedb-vector-store"
import {
  discoverVectorDatabases,
  extractSubfolderDatabase,
  invalidateVectorDatabaseCache,
} from "../../../../src/indexing/vector-store/database-manager"
import { computeCacheFilename } from "../../../../src/indexing/cache-manager"

const profile = { provider: "openai", modelId: "hardening-model", dimension: 2 } as const

const dirs: string[] = []
const stores: LanceDBVectorStore[] = []

afterEach(async () => {
  mock.restore()
  for (const store of stores.splice(0)) await store.close().catch(() => undefined)
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  invalidateVectorDatabaseCache()
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function point(id: string, filePath: string, vec: number[] = [1, 0]) {
  return {
    id,
    vector: vec,
    payload: {
      filePath,
      fileHash: `h-${id.slice(-4)}`,
      codeChunk: `export const v = ${id.slice(-4)}`,
      startLine: 1,
      endLine: 1,
    },
  }
}

function uuidFor(i: number): string {
  return `abcdef00-1234-4234-8234-${String(i).padStart(12, "0")}`
}

describe("database-manager native lock and auto-slice hardening", () => {
  test("countDistinctVectorFiles streams pinned snapshot outside native lock so high-lane search proceeds", async () => {
    const dir = tempDir("kilo-distinct-lock-")
    const workspace = path.join(dir, "ws")
    const cacheDir = path.join(dir, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(path.join(workspace, "a.ts"), "export const a = 1\n")
    fs.writeFileSync(path.join(workspace, "b.ts"), "export const b = 2\n")

    const store = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    stores.push(store)
    await store.initialize()
    await store.upsertPoints([
      point(uuidFor(1), "a.ts", [1, 0]),
      point(uuidFor(2), "a.ts", [0.9, 0.1]),
      point(uuidFor(3), "b.ts", [0.8, 0.2]),
    ])
    await store.markIndexingComplete()
    const dbPath = store.databasePath

    const liveReader = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    stores.push(liveReader)
    await liveReader.openExisting()

    const realLoader = await lanceLoader.loadLanceDB()
    const firstBatchStreamed = Promise.withResolvers<void>()
    const releaseStream = Promise.withResolvers<void>()
    let checkoutCalled = false
    let streamFinished = false

    spyOn(lanceLoader, "loadLanceDB").mockImplementation(async () => {
      return {
        ...realLoader,
        connect: async (uri: string, opts?: Record<string, unknown>) => {
          const conn = await realLoader.connect(uri, opts as never)
          if (opts?.readConsistencyInterval !== 0 || canonicalDbPath(uri) !== canonicalDbPath(dbPath)) return conn
          return Object.create(conn, {
            openTable: {
              value: async (name: string) => {
                const table = await conn.openTable(name)
                if (name !== "vector") return table
                return Object.create(table, {
                  checkoutLatest: {
                    value: async () => {
                      checkoutCalled = true
                      return table.checkoutLatest()
                    },
                  },
                  query: {
                    value: () => {
                      const query = table.query()
                      return Object.create(query, {
                        select: {
                          value: (columns: unknown) => {
                            const selected = query.select(columns as string[])
                            if (!Array.isArray(columns) || columns.join(",") !== "filePath") return selected
                            return (async function* () {
                              let batches = 0
                              for await (const batch of selected) {
                                yield batch
                                batches += 1
                                if (batches === 1) {
                                  firstBatchStreamed.resolve()
                                  await releaseStream.promise
                                }
                              }
                              streamFinished = true
                            })()
                          },
                        },
                      })
                    },
                  },
                })
              },
            },
          })
        },
      } as typeof realLoader
    })

    invalidateVectorDatabaseCache()
    const discoveryPromise = discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })

    await Promise.race([
      firstBatchStreamed.promise,
      Bun.sleep(5_000).then(() => {
        throw new Error("distinct vector file stream never started")
      }),
    ])
    expect(checkoutCalled).toBe(true)

    // While the distinct filePath stream is parked mid-iteration, high-lane lock and live/read-only searches complete.
    const highLaneResult = await Promise.race([
      withNativeLock(canonicalDbPath(dbPath), "high", async () => "high-lane-free"),
      Bun.sleep(2_000).then(() => "TIMEOUT_LOCKED"),
    ])
    expect(highLaneResult).toBe("high-lane-free")
    expect(streamFinished).toBe(false)

    const liveHits = await Promise.race([
      liveReader.search([1, 0], undefined, 0, 10),
      Bun.sleep(2_000).then(() => [] as Array<{ payload?: { filePath?: string } | null }>),
    ])
    expect(liveHits.length).toBeGreaterThan(0)

    const roHits = await Promise.race([
      searchLanceDbStoreReadOnly({ dbPath, queryVector: [1, 0], minScore: 0, maxResults: 10 }),
      Bun.sleep(2_000).then(() => [] as Array<{ payload?: { filePath?: string } | null }>),
    ])
    expect(roHits.length).toBeGreaterThan(0)

    releaseStream.resolve()
    const discovered = await discoveryPromise
    const unit = discovered.find((d) => d.kind === "unit")
    expect(unit).toBeDefined()
    expect(unit!.fileCount).toBe(2)
  }, 20_000)

  test("canonicalDbPath shares native lock queues and read-only search across symlink aliases", async () => {
    const dir = tempDir("kilo-canonical-symlink-")
    const realLanceDir = path.join(dir, "real-lancedb")
    const aliasLanceDir = path.join(dir, "alias-lancedb")
    const workspace = path.join(dir, "ws")
    fs.mkdirSync(workspace, { recursive: true })
    fs.symlinkSync(realLanceDir, aliasLanceDir, "dir")

    const realStore = new LanceDBVectorStore(workspace, profile.dimension, realLanceDir, profile)
    stores.push(realStore)
    await realStore.initialize()
    await realStore.upsertPoints([point(uuidFor(10), "src/a.ts")])
    await realStore.markIndexingComplete()

    const aliasStore = new LanceDBVectorStore(workspace, profile.dimension, aliasLanceDir, profile)
    stores.push(aliasStore)
    expect(aliasStore.databasePath).toBe(realStore.databasePath)
    expect(canonicalDbPath(aliasStore.databasePath)).toBe(canonicalDbPath(realStore.databasePath))
    // Nonexistent paths fall back to path.resolve without throwing.
    const missing = path.join(dir, "not-there", "..", "missing-db")
    expect(canonicalDbPath(missing)).toBe(path.resolve(missing))

    // A normal-lane job running via the alias blocks a high-lane job via the real path -> same lock queue.
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const order: string[] = []
    const aliasJob = withNativeLock(aliasStore.databasePath, "normal", async () => {
      entered.resolve()
      await gate.promise
      order.push("alias-normal")
    })
    await entered.promise
    const realJob = withNativeLock(realStore.databasePath, "high", async () => {
      order.push("real-high")
    })
    await Bun.sleep(25)
    expect(order).toEqual([])
    gate.resolve()
    await Promise.all([aliasJob, realJob])
    expect(order).toEqual(["alias-normal", "real-high"])

    // Read-only search via symlink alias and real path both return identical rows and share LRU handle key.
    const viaAlias = await searchLanceDbStoreReadOnly({
      dbPath: path.join(aliasLanceDir, computeLanceDBName(workspace, profile)),
      queryVector: [1, 0],
      minScore: 0,
      maxResults: 5,
    })
    const viaReal = await searchLanceDbStoreReadOnly({
      dbPath: realStore.databasePath,
      queryVector: [1, 0],
      minScore: 0,
      maxResults: 5,
    })
    expect(viaAlias.map((h) => h.id)).toEqual(viaReal.map((h) => h.id))
    expect(viaAlias.length).toBe(1)
  })

  test("auto-slice extract rolls back target DB and leaves prior cache intact when target cache write fails", async () => {
    const dir = tempDir("kilo-slice-cache-rollback-")
    const workspace = path.join(dir, "ws")
    const pkgDir = path.join(workspace, "pkg")
    const cacheDir = path.join(dir, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, "main.ts"), "export const m = 1\n")

    const source = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    stores.push(source)
    await source.initialize()
    await source.upsertPoints([point(uuidFor(20), "pkg/main.ts", [1, 0])])
    await source.markIndexingComplete()
    const sourceCachePath = path.join(cacheDir, "source-cache.json")
    fs.writeFileSync(sourceCachePath, JSON.stringify({ [path.join(pkgDir, "main.ts")]: "hash-main" }))
    const sourceDbPath = source.databasePath
    await source.close()

    const prior = new LanceDBVectorStore(pkgDir, profile.dimension, lanceDir, profile)
    stores.push(prior)
    await prior.initialize()
    await prior.upsertPoints([point(uuidFor(21), "old-only.ts", [0, 1])])
    await prior.markIndexingComplete()
    const targetDbPath = prior.databasePath
    await prior.close()

    const targetCachePath = path.join(cacheDir, computeCacheFilename(pkgDir, profile))
    const priorCacheRaw = JSON.stringify({ [path.join(pkgDir, "main.ts")]: "prior-cache-hash" })
    fs.writeFileSync(targetCachePath, priorCacheRaw)

    const origRename = fsp.rename.bind(fsp)
    let failCacheWrite = true
    const renameSpy = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      if (
        failCacheWrite &&
        String(from).startsWith(`${targetCachePath}.`) &&
        path.resolve(String(to)) === targetCachePath
      ) {
        throw new Error("simulated target cache writeAtomicJson failure")
      }
      return origRename(from, to)
    })

    const input = {
      sourceDbPath,
      sourceCachePath,
      workspacePath: workspace,
      subfolder: "pkg",
      targetCacheDirectory: cacheDir,
      targetLancedbDirectory: lanceDir,
      profile,
      markComplete: true,
    }

    // 1. Prior target exists: target DB restored from backup, prior cache JSON byte-identical, no .old-slice leftovers.
    await expect(extractSubfolderDatabase(input)).rejects.toThrow("simulated target cache writeAtomicJson failure")
    expect(fs.readFileSync(targetCachePath, "utf-8")).toBe(priorCacheRaw)
    expect(fs.readdirSync(lanceDir).some((n) => n.startsWith(".old-slice-") || n.startsWith(".slice-"))).toBe(false)

    const verifyPrior = new LanceDBVectorStore(pkgDir, profile.dimension, lanceDir, profile)
    stores.push(verifyPrior)
    await verifyPrior.openExisting()
    const priorRows = await verifyPrior.search([0, 1], undefined, 0, 10)
    expect(priorRows.map((r) => r.payload?.filePath)).toEqual(["old-only.ts"])
    await verifyPrior.close()

    // 2. Now allow cache write: swap + cache succeed together and backup removed only after both succeed.
    failCacheWrite = false
    const ok = await extractSubfolderDatabase(input)
    expect(ok.extractedFiles).toBe(1)
    expect(JSON.parse(fs.readFileSync(targetCachePath, "utf-8"))).toEqual({
      [path.join(pkgDir, "main.ts")]: "hash-main",
    })
    expect(fs.readdirSync(lanceDir).some((n) => n.startsWith(".old-slice-") || n.startsWith(".slice-"))).toBe(false)

    const verifyNew = new LanceDBVectorStore(pkgDir, profile.dimension, lanceDir, profile)
    stores.push(verifyNew)
    await verifyNew.openExisting()
    const newRows = await verifyNew.search([1, 0], undefined, 0, 10)
    expect(newRows.map((r) => r.payload?.filePath)).toEqual(["main.ts"])
    await verifyNew.close()

    // 3. Fresh target (no prior DB, no prior cache): failed cache write removes newly swapped target dir.
    const freshWorkspace = path.join(dir, "ws2")
    const freshPkg = path.join(freshWorkspace, "pkg")
    fs.mkdirSync(freshPkg, { recursive: true })
    fs.writeFileSync(path.join(freshPkg, "main.ts"), "export const m2 = 1\n")
    const freshTargetDb = path.join(lanceDir, computeLanceDBName(freshPkg, profile))
    const freshTargetCache = path.join(cacheDir, computeCacheFilename(freshPkg, profile))
    failCacheWrite = true
    // Point targetCachePath failure at fresh target cache file.
    renameSpy.mockImplementation(async (from, to) => {
      if (
        failCacheWrite &&
        String(from).startsWith(`${freshTargetCache}.`) &&
        path.resolve(String(to)) === freshTargetCache
      ) {
        throw new Error("simulated fresh target cache failure")
      }
      return origRename(from, to)
    })

    await expect(
      extractSubfolderDatabase({ ...input, workspacePath: freshWorkspace, subfolder: "pkg" }),
    ).rejects.toThrow("simulated fresh target cache failure")
    expect(fs.existsSync(freshTargetDb)).toBe(false)
    expect(fs.existsSync(freshTargetCache)).toBe(false)
    expect(fs.readdirSync(lanceDir).some((n) => n.startsWith(".old-slice-") || n.startsWith(".slice-"))).toBe(false)
    failCacheWrite = false
    renameSpy.mockRestore()
  })

  test("auto-slice failed backup restore keeps backup dir and surfaces backupDbPath", async () => {
    const dir = tempDir("kilo-slice-restore-fail-")
    const workspace = path.join(dir, "ws")
    const pkgDir = path.join(workspace, "pkg")
    const cacheDir = path.join(dir, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, "main.ts"), "export const m = 1\n")

    const source = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    stores.push(source)
    await source.initialize()
    await source.upsertPoints([point(uuidFor(30), "pkg/main.ts", [1, 0])])
    await source.markIndexingComplete()
    const sourceDbPath = source.databasePath

    const prior = new LanceDBVectorStore(pkgDir, profile.dimension, lanceDir, profile)
    stores.push(prior)
    await prior.initialize()
    await prior.upsertPoints([point(uuidFor(31), "old-only.ts", [0, 1])])
    await prior.markIndexingComplete()
    const targetDbPath = prior.databasePath
    await prior.close()

    const origRename = fsp.rename.bind(fsp)
    spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      // Force staging -> target rename failure AND backup -> target restore failure.
      if (path.resolve(String(to)) === targetDbPath && String(from).includes(`${path.sep}.`)) {
        throw new Error("simulated double rename failure")
      }
      return origRename(from, to)
    })

    let thrown: Error | undefined
    try {
      await extractSubfolderDatabase({
        sourceDbPath,
        workspacePath: workspace,
        subfolder: "pkg",
        targetCacheDirectory: cacheDir,
        targetLancedbDirectory: lanceDir,
        profile,
        markComplete: true,
      })
    } catch (err) {
      thrown = err as Error
    }
    mock.restore()

    expect(thrown).toBeDefined()
    expect(thrown!.message).toContain(".old-slice-")
    const backups = fs.readdirSync(lanceDir).filter((n) => n.startsWith(".old-slice-"))
    expect(backups.length).toBe(1)
    expect(fs.existsSync(path.join(lanceDir, backups[0]!, "metadata.lance"))).toBe(true)
  })
})
