import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { loadLanceDB } from "../../../../src/indexing/vector-store/lancedb-loader"
import {
  LanceDBVectorStore,
  searchLanceDbStoreReadOnly,
  withNativeLock,
} from "../../../../src/indexing/vector-store/lancedb-vector-store"
import { maintainOfflineVectorDatabase } from "../../../../src/indexing/vector-store/database-manager"

const dirs: string[] = []
const stores: LanceDBVectorStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function createStore(
  workspace: string,
  indexes: string,
  profile = { provider: "openai", modelId: "model-a", dimension: 2 },
): LanceDBVectorStore {
  const store = new LanceDBVectorStore(workspace, profile.dimension, indexes, profile)
  stores.push(store)
  return store
}

function point(id: string, filePath: string, vector: number[] = [1, 0]) {
  return {
    id,
    vector,
    payload: { filePath, fileHash: `hash-${id}`, codeChunk: `chunk ${id}`, startLine: 1, endLine: 1 },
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

describe("withNativeLock lanes", () => {
  test("never preempts running callback, prioritizes high over normal/low, serializes per key", async () => {
    const key = `/virtual/native-lock-a-${Date.now()}`
    const otherKey = `/virtual/native-lock-b-${Date.now()}`
    const order: string[] = []
    const gate = Promise.withResolvers<void>()
    let active = 0
    let maxActive = 0

    const tracked = (label: string, opts?: { wait?: boolean; fail?: boolean }) =>
      withNativeLock(key, (opts as { lane?: "high" | "normal" | "low" } | undefined)?.lane ?? "normal", async () => {
        active++
        maxActive = Math.max(maxActive, active)
        order.push(label)
        if (opts?.wait) await gate.promise
        active--
        if (opts?.fail) throw new Error(`fail:${label}`)
        return label
      })

    const first = withNativeLock(key, "normal", async () => {
      active++
      maxActive = Math.max(maxActive, active)
      order.push("running")
      await gate.promise
      active--
      return "running"
    })
    // Second independent key runs immediately even while `key` is blocked.
    const independent = withNativeLock(otherKey, "low", async () => "other-done")

    const low = withNativeLock(key, "low", async () => {
      order.push("low")
      return "low"
    })
    const n1 = withNativeLock(key, "normal", async () => {
      order.push("normal-1")
      return "n1"
    })
    const h1 = withNativeLock(key, "high", async () => {
      order.push("high-1")
      return "h1"
    })
    const h2 = withNativeLock(key, "high", async () => {
      order.push("high-2")
      return "h2"
    })

    expect(await independent).toBe("other-done")
    expect(order).toEqual(["running"])
    gate.resolve()
    await Promise.all([first, low, n1, h1, h2, tracked("after")])
    expect(maxActive).toBe(1)
    expect(order.slice(0, 4)).toEqual(["running", "high-1", "high-2", "normal-1"])
    expect(order.at(-1)).not.toBe("running")

    await expect(
      withNativeLock(key, "high", async () => {
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    expect(await withNativeLock(key, "low", async () => "still-healthy")).toBe("still-healthy")
  })

  test("allows low lane to run after 10 consecutive normal jobs (starvation guard)", async () => {
    const key = `/virtual/native-lock-starve-${Date.now()}`
    const gate = Promise.withResolvers<void>()
    const order: string[] = []

    const running = withNativeLock(key, "normal", async () => {
      order.push("normal-running")
      await gate.promise
    })
    const low = withNativeLock(key, "low", async () => {
      order.push("low")
    })
    const normals: Array<Promise<void>> = []
    for (let i = 0; i < 12; i++) {
      normals.push(
        withNativeLock(key, "normal", async () => {
          order.push(`normal-${i}`)
        }),
      )
    }
    gate.resolve()
    await Promise.all([running, low, ...normals])
    expect(order.indexOf("low")).toBe(10)
    expect(order.slice(0, 10).every((entry) => entry.startsWith("normal"))).toBe(true)
  })
})

describe("LanceDB metadata partial lifecycle", () => {
  test("roundtrips partial and complete metadata with sanitized error and preserved profile", async () => {
    const dir = tempDir("kilo-lancedb-partial-meta-")
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace, { recursive: true })
    const store = createStore(workspace, path.join(dir, "indexes"))
    await store.initialize()
    await store.upsertPoints([point("11111111-1111-1111-1111-111111111111", "a.ts")])
    await store.markIndexingComplete()

    const initial = await readMeta(store.databasePath)
    expect(initial["indexing_complete"]).toBe("true")
    expect(initial["incomplete_files"]).toBe("0")
    expect(initial["last_scan_error"]).toBe("")

    await store.markIndexingPartial({
      failedFiles: 2.7,
      message: "Bearer supersecrettokenvalue failed and sk-1234567890abcdefghijklmnop token\n" + "z".repeat(500),
    })
    const partial = await readMeta(store.databasePath)
    expect(partial["indexing_complete"]).toBe("false")
    expect(partial["incomplete_files"]).toBe("2")
    expect(partial["last_scan_error"]!.length).toBeLessThanOrEqual(300)
    expect(partial["last_scan_error"]).not.toContain("supersecrettokenvalue")
    expect(partial["last_scan_error"]).not.toContain("sk-1234567890abcdefghijklmnop")
    expect(partial["embedding_provider"]).toBe("openai")
    expect(partial["embedding_model_id"]).toBe("model-a")
    expect(partial["embedding_dimension"]).toBe("2")

    await store.markIndexingIncomplete()
    const incomplete = await readMeta(store.databasePath)
    expect(incomplete["indexing_complete"]).toBe("false")
    expect(incomplete["incomplete_files"]).toBe("0")
    expect(incomplete["last_scan_error"]).toBe("")

    await store.markIndexingPartial({ failedFiles: 5 })
    await store.markIndexingComplete()
    const complete = await readMeta(store.databasePath)
    expect(complete["indexing_complete"]).toBe("true")
    expect(complete["incomplete_files"]).toBe("0")
    expect(complete["last_scan_error"]).toBe("")
    expect(complete["embedding_model_id"]).toBe("model-a")
  })
})

describe("searchLanceDbStoreReadOnly", () => {
  test("matches live search, gates partial/profile/dim, skips missing dirs, and survives concurrent compact", async () => {
    const dir = tempDir("kilo-lancedb-readonly-")
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace, { recursive: true })
    const store = createStore(workspace, path.join(dir, "indexes"))
    await store.initialize()
    await store.upsertPoints([
      point("22222222-2222-2222-2222-222222222201", "src/a.ts", [1, 0]),
      point("22222222-2222-2222-2222-222222222202", "src/b.ts", [0, 1]),
    ])
    await store.markIndexingComplete()
    const dbPath = store.databasePath

    const live = await store.search([1, 0], undefined, 0, 10)
    const ro = await searchLanceDbStoreReadOnly({ dbPath, queryVector: [1, 0], minScore: 0, maxResults: 10 })
    expect(ro.map((r) => r.payload?.filePath)).toEqual(live.map((r) => r.payload?.filePath))
    expect(ro[0]?.id).toBe(live[0]?.id)
    expect(ro[0]?.score).toBeCloseTo(live[0]!.score, 5)

    await store.markIndexingPartial({ failedFiles: 1 })
    expect(await searchLanceDbStoreReadOnly({ dbPath, queryVector: [1, 0], minScore: 0, maxResults: 10 })).toEqual([])
    const allowed = await searchLanceDbStoreReadOnly({
      dbPath,
      queryVector: [1, 0],
      minScore: 0,
      maxResults: 10,
      allowPartial: true,
    })
    expect(allowed.map((r) => r.payload?.filePath)).toEqual(["src/a.ts"])

    expect(
      await searchLanceDbStoreReadOnly({
        dbPath,
        queryVector: [1, 0],
        minScore: 0,
        maxResults: 10,
        allowPartial: true,
        expectedProfile: { provider: "openai", modelId: "wrong-model", dimension: 2 },
      }),
    ).toEqual([])
    expect(
      await searchLanceDbStoreReadOnly({
        dbPath,
        queryVector: [1, 0, 0],
        minScore: 0,
        maxResults: 10,
        allowPartial: true,
        expectedProfile: { provider: "openai", modelId: "model-a", dimension: 3 },
      }),
    ).toEqual([])

    await store.markIndexingComplete()
    const profileHits = await searchLanceDbStoreReadOnly({
      dbPath,
      queryVector: [1, 0],
      minScore: 0,
      maxResults: 10,
      expectedProfile: { provider: "openai", modelId: "model-a", dimension: 2 },
    })
    expect(profileHits.length).toBeGreaterThan(0)

    const missing = path.join(dir, "does-not-exist")
    expect(
      await searchLanceDbStoreReadOnly({ dbPath: missing, queryVector: [1, 0], minScore: 0, maxResults: 10 }),
    ).toEqual([])
    expect(fs.existsSync(missing)).toBe(false)

    // Run concurrent read-only queries while live maintainTables compacts: no deadlock or lock nesting.
    const compact = store.maintainTables({ prune: false, compact: true, unitDir: workspace, retentionMs: 0 })
    const searches = Promise.all(
      Array.from({ length: 5 }, () =>
        searchLanceDbStoreReadOnly({ dbPath, queryVector: [1, 0], minScore: 0, maxResults: 10 }),
      ),
    )
    const [maintResult, results] = await Promise.all([compact, searches])
    expect(maintResult.removedFiles).toBe(0)
    for (const batch of results) expect(batch.length).toBeGreaterThan(0)
  })

  test("bounded LRU handles many databases without leaking or failing later lookups", async () => {
    const dir = tempDir("kilo-lancedb-readonly-lru-")
    const dbPaths: string[] = []
    for (let i = 0; i < 10; i++) {
      const workspace = path.join(dir, `ws-${i}`)
      fs.mkdirSync(workspace, { recursive: true })
      const store = createStore(workspace, path.join(dir, `indexes-${i}`))
      await store.initialize()
      await store.upsertPoints([point(`33333333-3333-3333-3333-33333333333${i}`, `file-${i}.ts`, [1, 0])])
      await store.markIndexingComplete()
      await store.close()
      dbPaths.push(store.databasePath)
    }
    for (let i = 0; i < dbPaths.length; i++) {
      const hits = await searchLanceDbStoreReadOnly({
        dbPath: dbPaths[i]!,
        queryVector: [1, 0],
        minScore: 0,
        maxResults: 5,
      })
      expect(hits.map((h) => h.payload?.filePath)).toEqual([`file-${i}.ts`])
    }
  })
})

describe("live and offline maintenance", () => {
  test("maintainTables prunes stale/ignored/escaping paths without touching indexing_complete", async () => {
    const dir = tempDir("kilo-lancedb-maintain-live-")
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
    fs.writeFileSync(path.join(workspace, ".gitignore"), "*.log\n")
    fs.writeFileSync(path.join(workspace, "src", "keep.ts"), "export const a = 1\n")
    const store = createStore(workspace, path.join(dir, "indexes"))
    await store.initialize()
    await store.upsertPoints([
      point("44444444-4444-4444-4444-444444444401", "src/keep.ts", [1, 0]),
      point("44444444-4444-4444-4444-444444444402", "src/keep.ts", [0.9, 0.1]),
      point("44444444-4444-4444-4444-444444444403", "src/gone.ts", [0, 1]),
      point("44444444-4444-4444-4444-444444444404", "debug.log", [0, 1]),
      point("44444444-4444-4444-4444-444444444405", "../escape.ts", [0, 1]),
    ])
    await store.markIndexingComplete()

    const synced: string[] = []
    let flushed = 0
    const res = await store.maintainTables({
      prune: true,
      compact: true,
      unitDir: workspace,
      retentionMs: 0,
      syncCacheKey: (abs) => synced.push(abs),
      flushCache: async () => {
        flushed++
      },
    })
    expect(res.removedFiles).toBe(3)
    expect(res.removedChunks).toBe(3)
    expect(flushed).toBe(1)
    expect(synced.sort()).toEqual(
      [
        path.resolve(workspace, "src/gone.ts"),
        path.resolve(workspace, "debug.log"),
        path.resolve(workspace, "../escape.ts"),
      ].sort(),
    )
    expect(res.beforeBytes).toBeGreaterThan(0)
    expect(res.afterBytes).toBeGreaterThan(0)
    expect(res.reclaimedBytes).toBe(Math.max(0, res.beforeBytes - res.afterBytes))

    const meta = await readMeta(store.databasePath)
    expect(meta["indexing_complete"]).toBe("true")
    const remaining = await store.search([1, 0], undefined, 0, 10)
    expect(remaining.every((r) => r.payload?.filePath === "src/keep.ts")).toBe(true)

    const compactOnly = await store.maintainTables({ prune: false, compact: true, unitDir: workspace, retentionMs: 0 })
    expect(compactOnly.removedFiles).toBe(0)
    expect(compactOnly.removedChunks).toBe(0)
  })

  test("maintainOfflineVectorDatabase prunes, cleans cache JSON atomically, skips missing DB, honors cancel", async () => {
    const dir = tempDir("kilo-lancedb-maintain-offline-")
    const workspace = path.join(dir, "workspace")
    const cacheDir = path.join(dir, "cache")
    fs.mkdirSync(workspace, { recursive: true })
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(workspace, "keep.ts"), "export const keep = 1\n")

    const store = createStore(workspace, path.join(dir, "indexes"))
    await store.initialize()
    await store.upsertPoints([
      point("55555555-5555-5555-5555-555555555501", "keep.ts", [1, 0]),
      point("55555555-5555-5555-5555-555555555502", "old.ts", [0, 1]),
    ])
    await store.markIndexingComplete()
    const dbPath = store.databasePath
    await store.close()

    const cachePath = path.join(cacheDir, "index-cache.json")
    const keepKey = path.join(workspace, "keep.ts")
    const oldKey = path.join(workspace, "old.ts")
    const missingKey = path.join(workspace, "missing.ts")
    fs.writeFileSync(cachePath, JSON.stringify({ [keepKey]: "h1", [oldKey]: "h2", [missingKey]: "h3" }))

    // Pre-cancelled run does not delete vectors or rewrite cache JSON.
    const cancelled = await maintainOfflineVectorDatabase({
      dbPath,
      unitDir: workspace,
      cachePath,
      prune: true,
      compact: true,
      retentionMs: 0,
      isCancelled: () => true,
    })
    expect(cancelled.skipped).toBe("cancelled")
    expect(JSON.parse(fs.readFileSync(cachePath, "utf-8"))[oldKey]).toBe("h2")

    const res = await maintainOfflineVectorDatabase({
      dbPath,
      unitDir: workspace,
      cachePath,
      prune: true,
      compact: true,
      retentionMs: 0,
    })
    expect(res.skipped).toBeUndefined()
    expect(res.removedFiles).toBe(1)
    expect(res.removedChunks).toBe(1)
    const meta = await readMeta(dbPath)
    expect(meta["indexing_complete"]).toBe("true")
    const ro = await searchLanceDbStoreReadOnly({ dbPath, queryVector: [1, 0], minScore: 0, maxResults: 10 })
    expect(ro.map((r) => r.payload?.filePath)).toEqual(["keep.ts"])

    const cacheAfter = JSON.parse(fs.readFileSync(cachePath, "utf-8"))
    expect(Object.keys(cacheAfter)).toEqual([keepKey])
    expect(fs.readdirSync(cacheDir).some((name) => name.endsWith(".tmp"))).toBe(false)
    // Offline maintenance does not write maintenance sidecar (main caller records sidecar).
    expect(fs.existsSync(path.join(cacheDir, "vector-db-maintenance.json"))).toBe(false)

    const missingDb = path.join(dir, "never-created-db")
    const missingRes = await maintainOfflineVectorDatabase({
      dbPath: missingDb,
      unitDir: workspace,
      prune: true,
      compact: true,
    })
    expect(missingRes.skipped).toBe("not_indexed")
    expect(fs.existsSync(missingDb)).toBe(false)
  })
})
