import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { CacheManager, computeCacheFilename } from "../../../../src/indexing/cache-manager"
import type { EmbeddingProfile } from "../../../../src/indexing/embedding-profile"
import { LanceDBVectorStore, computeLanceDBName } from "../../../../src/indexing/vector-store/lancedb-vector-store"
import {
  AutoSliceTargetInUseError,
  compactVectorDatabase,
  discoverVectorDatabases,
  extractSubfolderDatabase,
  readMaintenanceHistory,
  recordMaintenanceHistory,
  resolveVirtualUnitMembers,
  tryAutoSliceSubfolderDatabase,
  upsertCollection,
  type VectorDatabaseCollection,
  type VectorDatabaseInfo,
} from "../../../../src/indexing/vector-store/database-manager"
import { invalidateVectorDatabaseCache } from "../../../../src/indexing/vector-store/database-manager"

const dirs: string[] = []

afterEach(async () => {
  invalidateVectorDatabaseCache()
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const profile: EmbeddingProfile = { provider: "openai", modelId: "embed-model-a", dimension: 2 }

function vec(id: string, filePath: string, x = 1) {
  return {
    id,
    vector: [x, 1 - x],
    payload: { filePath, fileHash: `h-${id.slice(0, 4)}`, codeChunk: `code ${filePath}`, startLine: 1, endLine: 1 },
  }
}

describe("database-manager fileCount vs hashCacheCount and invalidation", () => {
  test("counts distinct vector filePaths, excludes legacy cache from hashCacheCount, invalidates via cachePath", async () => {
    const root = await makeTempDir("kilo-dbmgr-counts-")
    const workspace = path.join(root, "ws")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    await fs.mkdir(workspace, { recursive: true })
    for (const name of ["a.ts", "b.ts", "empty.ts"]) await fs.writeFile(path.join(workspace, name), "x")

    const store = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    await store.initialize()
    await store.upsertPoints([
      vec("11111111-1111-1111-1111-111111111101", "a.ts", 1),
      vec("11111111-1111-1111-1111-111111111102", "a.ts", 0.9),
      vec("11111111-1111-1111-1111-111111111103", "b.ts", 0),
    ])
    await store.markIndexingComplete()
    const dbPath = store.databasePath
    await store.close()

    // Profile-matched hash cache includes a zero-block file `empty.ts` (3 keys), while vector store has 2 distinct files.
    const cache = new CacheManager(cacheDir, workspace, profile)
    await cache.initialize()
    cache.updateHash(path.join(workspace, "a.ts"), "h1")
    cache.updateHash(path.join(workspace, "b.ts"), "h2")
    cache.updateHash(path.join(workspace, "empty.ts"), "h3")
    await cache.flush()
    expect(await computeCacheFilename(workspace, profile)).toBeTruthy()
    const profileCachePath = path.join(cacheDir, computeCacheFilename(workspace, profile))

    // Legacy unprofiled cache has an extra key that must never appear in hashCacheCount.
    await fs.writeFile(
      path.join(cacheDir, computeCacheFilename(workspace)),
      JSON.stringify({ "/legacy/only.ts": "old" }),
    )

    invalidateVectorDatabaseCache()
    const first = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const unit = first.find((d) => d.kind === "unit" && d.workspacePath === workspace)!
    expect(unit).toBeDefined()
    expect(unit.chunkCount).toBe(3)
    expect(unit.fileCount).toBe(2)
    expect(unit.hashCacheCount).toBe(3)

    // New row inserted into vector store changes dbStamp: distinct count refreshes when idle.
    const store2 = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    await store2.openExisting()
    await store2.upsertPoints([vec("11111111-1111-1111-1111-111111111104", "c.ts", 0.5)])
    await store2.close()

    // While unit is reported running, cached fileCount is reused without re-counting native vector paths.
    const runningDisc = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
      runningUnitPaths: [workspace],
    })
    expect(runningDisc.find((d) => d.id === unit.id)!.fileCount).toBe(2)

    // Invalidating via cachePath also clears distinct vector file count cache so idle discovery recomputes.
    invalidateVectorDatabaseCache(profileCachePath)
    const afterInvalidate = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    expect(afterInvalidate.find((d) => d.id === unit.id)!.fileCount).toBe(3)
    expect(dbPath).toBeTruthy()
  })
})

describe("virtual sourceIds aggregation and resolveVirtualUnitMembers", () => {
  test("expands explicit sourceIds without mirroring root, dedupes, tracks constituentIds and complete", async () => {
    const root = await makeTempDir("kilo-dbmgr-virtual-")
    const workspace = path.join(root, "ws")
    const subA = path.join(workspace, "subA")
    const subB = path.join(workspace, "subB")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    await fs.mkdir(subA, { recursive: true })
    await fs.mkdir(subB, { recursive: true })
    await fs.writeFile(path.join(subA, "a.ts"), "export const a = 1\n")
    await fs.writeFile(path.join(subB, "b.ts"), "export const b = 1\n")

    const rootStore = new LanceDBVectorStore(workspace, 2, lanceDir, profile)
    await rootStore.initialize()
    await rootStore.upsertPoints([
      vec("aaaaaaaa-1111-1111-1111-111111111101", "root.ts", 1),
      vec("aaaaaaaa-1111-1111-1111-111111111102", "subA/a.ts", 0),
    ])
    await rootStore.markIndexingComplete()
    await rootStore.close()

    const aStore = new LanceDBVectorStore(subA, 2, lanceDir, profile)
    await aStore.initialize()
    await aStore.upsertPoints([vec("bbbbbbbb-1111-1111-1111-111111111101", "a.ts", 1)])
    await aStore.markIndexingComplete()
    await aStore.close()

    // Partial store for subB -> complete should be false on virtual referencing it.
    const bStore = new LanceDBVectorStore(subB, 2, lanceDir, profile)
    await bStore.initialize()
    await bStore.upsertPoints([vec("cccccccc-1111-1111-1111-111111111101", "b.ts", 1)])
    await bStore.markIndexingPartial({ failedFiles: 1, message: "partial failure" })
    await bStore.close()

    invalidateVectorDatabaseCache()
    const before = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const rootUnit = before.find((d) => d.kind === "unit" && d.workspacePath === workspace)!
    const unitA = before.find((d) => d.kind === "unit" && d.workspacePath === subA)!
    const unitB = before.find((d) => d.kind === "unit" && d.workspacePath === subB)!
    expect(rootUnit && unitA && unitB).toBeTruthy()
    expect(unitB.complete).toBe(false)
    expect(unitB.incompleteFiles).toBe(1)
    expect(unitB.lastScanError).toBe("partial failure")

    const now = Date.now()
    const col: VectorDatabaseCollection = {
      id: "virt-explicit",
      name: "Only A",
      kind: "virtual",
      workspacePath: workspace,
      includePaths: [],
      sourceIds: [unitA.id, unitA.id],
      provider: profile.provider,
      modelId: profile.modelId,
      dimension: profile.dimension,
      createdAt: now,
      updatedAt: now,
    }
    await upsertCollection(cacheDir, col)

    // Pure helper resolves members and dedupes by dbPath.
    const members = resolveVirtualUnitMembers(col, [rootUnit, unitA, unitB])
    expect(members.map((m) => m.id)).toEqual([unitA.id])

    const withVirt = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const virt = withVirt.find((d) => d.id === col.id)!
    expect(virt.chunkCount).toBe(1)
    expect(virt.constituentIds).toEqual([unitA.id])
    expect(virt.complete).toBe(true)

    // Including partial unitB and missing id marks virtual complete=false but still aggregates valid members.
    const col2: VectorDatabaseCollection = {
      ...col,
      id: "virt-mixed",
      name: "A + B + missing",
      sourceIds: [unitA.id, unitB.id, "unit:nonexistent"],
    }
    await upsertCollection(cacheDir, col2)
    const afterMixed = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const virt2 = afterMixed.find((d) => d.id === col2.id)!
    expect(virt2.chunkCount).toBe(unitA.chunkCount + unitB.chunkCount)
    expect(virt2.constituentIds?.sort()).toEqual([unitA.id, unitB.id].sort())
    expect(virt2.complete).toBe(false)
    expect(virt2.incompleteFiles).toBe(1)

    // Sidecar maintenance history surfaces on unit rows and aggregates into virtual rows.
    await recordMaintenanceHistory(cacheDir, unitA.dbPath!, { lastCompactedAt: now + 10, lastReclaimedBytes: 1234 })
    const afterSidecar = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    expect(afterSidecar.find((d) => d.id === unitA.id)!.lastCompactedAt).toBe(now + 10)
    expect(afterSidecar.find((d) => d.id === unitA.id)!.lastReclaimedBytes).toBe(1234)
    const virtSidecar = afterSidecar.find((d) => d.id === col.id)!
    expect(virtSidecar.lastCompactedAt).toBe(now + 10)
    expect(virtSidecar.lastReclaimedBytes).toBe(1234)
    const rawHistory = await readMaintenanceHistory(cacheDir)
    expect(rawHistory.version).toBe(1)
    expect(rawHistory.entries[path.resolve(unitA.dbPath!)]!.lastReclaimedBytes).toBe(1234)
  })

  test("resolveVirtualUnitMembers handles nested virtual and cycles without infinite recursion", () => {
    const base = {
      workspacePath: "/ws",
      includePaths: [],
      provider: "openai",
      modelId: "m",
      dimension: 2,
      createdAt: 1,
      updatedAt: 1,
    }
    const u: VectorDatabaseInfo = {
      id: "unit:u1",
      name: "u1",
      kind: "unit",
      workspacePath: "/ws/sub",
      includePaths: ["sub"],
      isWholeWorkspace: false,
      provider: "openai",
      modelId: "m",
      dimension: 2,
      complete: true,
      chunkCount: 5,
      fileCount: 2,
      diskBytes: 100,
      updatedAt: 1,
      inWorkspace: true,
    }
    const nested = {
      ...base,
      id: "v-inner",
      name: "inner",
      kind: "virtual" as const,
      sourceIds: [u.id],
      includePaths: [],
    }
    const nestedInfo: VectorDatabaseInfo = {
      ...u,
      id: nested.id,
      name: nested.name,
      kind: "virtual",
      sourceIds: [u.id],
    }
    const outer: VectorDatabaseCollection = {
      ...base,
      id: "v-outer",
      name: "outer",
      kind: "virtual",
      sourceIds: [nested.id],
    }
    expect(resolveVirtualUnitMembers(outer, [u, nestedInfo]).map((m) => m.id)).toEqual([u.id])

    const cyclicA: VectorDatabaseCollection = { ...outer, id: "cyc-a", sourceIds: ["cyc-b"] }
    const cyclicB: VectorDatabaseInfo = { ...nestedInfo, id: "cyc-b", sourceIds: ["cyc-a"] }
    expect(() => resolveVirtualUnitMembers(cyclicA, [cyclicB])).not.toThrow()
  })
})

describe("auto-slice guards and compact sidecar", () => {
  test("non-empty partial source is not sliced and does not create target directory", async () => {
    const root = await makeTempDir("kilo-dbmgr-incomplete-slice-")
    const workspace = path.join(root, "ws")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    await fs.mkdir(path.join(workspace, "pkg"), { recursive: true })
    await fs.writeFile(path.join(workspace, "pkg", "main.ts"), "export const m = 1\n")

    const store = new LanceDBVectorStore(workspace, 2, lanceDir, profile)
    await store.initialize()
    await store.upsertPoints([vec("dddddddd-1111-1111-1111-111111111101", "pkg/main.ts", 1)])
    // Partial (not complete) root source, with non-empty matching chunk in pkg/.
    await store.markIndexingPartial({ failedFiles: 1, message: "one failed" })
    await store.close()

    const res = await tryAutoSliceSubfolderDatabase({
      workspacePath: workspace,
      subfolder: "pkg",
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      profile,
    })
    expect(res.sliced).toBe(false)
    expect(res.reason).toBe("incomplete_source")
    const targetDbPath = path.join(lanceDir, computeLanceDBName(path.join(workspace, "pkg"), profile))
    expect(await Bun.file(path.join(targetDbPath, "metadata.lance")).exists()).toBe(false)
  })

  test("isTargetInUse prevents overwriting target in auto-slice and in extractSubfolderDatabase swap", async () => {
    const root = await makeTempDir("kilo-dbmgr-live-slice-")
    const workspace = path.join(root, "ws")
    const pkgDir = path.join(workspace, "pkg")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    await fs.mkdir(pkgDir, { recursive: true })
    await fs.writeFile(path.join(pkgDir, "main.ts"), "export const m = 1\n")

    const source = new LanceDBVectorStore(workspace, 2, lanceDir, profile)
    await source.initialize()
    await source.upsertPoints([
      vec("eeeeeeee-1111-1111-1111-111111111101", "pkg/main.ts", 1),
      vec("eeeeeeee-1111-1111-1111-111111111102", "other.ts", 0),
    ])
    await source.markIndexingComplete()
    await source.close()

    const liveGuard = await tryAutoSliceSubfolderDatabase({
      workspacePath: workspace,
      subfolder: "pkg",
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      profile,
      isTargetInUse: (targetUnitDir) => path.resolve(targetUnitDir) === path.resolve(pkgDir),
    })
    expect(liveGuard.sliced).toBe(false)
    expect(liveGuard.reason).toBe("live_unit")

    // Pre-populate a valid target DB and verify TOCTOU isTargetInUse inside extractSubfolderDatabase preserves it.
    const target = new LanceDBVectorStore(pkgDir, 2, lanceDir, profile)
    await target.initialize()
    await target.upsertPoints([vec("ffffffff-1111-1111-1111-111111111101", "existing.ts", 1)])
    await target.markIndexingComplete()
    const targetDbPath = target.databasePath
    await target.close()

    const input = {
      sourceDbPath: source.databasePath,
      workspacePath: workspace,
      subfolder: "pkg",
      targetCacheDirectory: cacheDir,
      targetLancedbDirectory: lanceDir,
      profile,
      markComplete: true,
      isTargetInUse: () => true,
    }
    await expect(extractSubfolderDatabase(input)).rejects.toThrow(AutoSliceTargetInUseError)
    // Target still contains original existing.ts, untouched.
    const verifyTarget = new LanceDBVectorStore(pkgDir, 2, lanceDir, profile)
    await verifyTarget.openExisting()
    const hits = await verifyTarget.search([1, 0], undefined, 0, 10)
    await verifyTarget.close()
    expect(hits.map((h) => h.payload?.filePath)).toEqual(["existing.ts"])
    expect(targetDbPath).toBeTruthy()
    expect((await fs.readdir(lanceDir)).some((n) => n.includes(".staging-") || n.includes(".old-slice-"))).toBe(false)
  })

  test("compactVectorDatabase records sidecar lastCompactedAt and lastReclaimedBytes surfaced by discovery", async () => {
    const root = await makeTempDir("kilo-dbmgr-compact-history-")
    const workspace = path.join(root, "ws")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(path.join(workspace, "a.ts"), "export const a = 1\n")

    const store = new LanceDBVectorStore(workspace, 2, lanceDir, profile)
    await store.initialize()
    for (let i = 0; i < 4; i++) {
      await store.upsertPoints([vec(`abcdabcd-1111-1111-1111-11111111110${i}`, "a.ts", i / 10)], { skipDelete: true })
    }
    await store.markIndexingComplete()
    const dbPath = store.databasePath
    await store.close()

    const compacted = await compactVectorDatabase(dbPath, 0, cacheDir)
    expect(compacted.reclaimedBytes).toBeGreaterThanOrEqual(0)
    const info = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const unit = info.find((d) => d.kind === "unit")!
    expect(unit.lastCompactedAt).toBeGreaterThan(0)
    expect(unit.lastReclaimedBytes).toBe(compacted.reclaimedBytes)
    expect(unit.reclaimableBytes).toBeGreaterThanOrEqual(0)
  })
})
