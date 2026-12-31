import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import {
  BATCH_PROCESSING_CONCURRENCY,
  BATCH_SEGMENT_THRESHOLD,
  CODEBASE_INDEX_DEFAULTS,
  DEFAULT_MAX_SEARCH_RESULTS,
  DEFAULT_SCANNER_CONCURRENCY,
  DEFAULT_SCANNER_MAX_BATCH_RETRIES,
  DEFAULT_SEARCH_MIN_SCORE,
  DEFAULT_WATCHER_DEBOUNCE_MS,
} from "../../../../src/indexing/constants"
import { FileIgnore } from "../../../../src/file/ignore"
import { CacheManager } from "../../../../src/indexing/cache-manager"
import type { EmbeddingProfile } from "../../../../src/indexing/embedding-profile"
import { LanceDBVectorStore } from "../../../../src/indexing/vector-store/lancedb-vector-store"
import {
  compactVectorDatabase,
  deleteVectorDatabaseFiles,
  discoverVectorDatabases,
  extractSubfolderDatabase,
  mergeVectorDatabases,
  pruneVectorDatabase,
  readCollections,
  tryAutoSliceSubfolderDatabase,
} from "../../../../src/indexing/vector-store/database-manager"

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe("indexing speed defaults & lockfile ignores", () => {
  test("uses tuned default search, batch, concurrency, retry, and debounce settings", () => {
    expect(CODEBASE_INDEX_DEFAULTS.DEFAULT_SEARCH_MIN_SCORE).toBe(0.35)
    expect(DEFAULT_SEARCH_MIN_SCORE).toBe(0.35)
    expect(CODEBASE_INDEX_DEFAULTS.DEFAULT_SEARCH_RESULTS).toBe(30)
    expect(DEFAULT_MAX_SEARCH_RESULTS).toBe(30)
    expect(CODEBASE_INDEX_DEFAULTS.DEFAULT_EMBEDDING_BATCH_SIZE).toBe(150)
    expect(BATCH_SEGMENT_THRESHOLD).toBe(150)
    expect(DEFAULT_SCANNER_CONCURRENCY).toBe(20)
    expect(BATCH_PROCESSING_CONCURRENCY).toBe(20)
    expect(CODEBASE_INDEX_DEFAULTS.DEFAULT_SCANNER_MAX_BATCH_RETRIES).toBe(5)
    expect(DEFAULT_SCANNER_MAX_BATCH_RETRIES).toBe(5)
    expect(DEFAULT_WATCHER_DEBOUNCE_MS).toBe(5_000)
  })

  test("ignores common lockfiles by default", () => {
    expect(FileIgnore.match("package-lock.json")).toBe(true)
    expect(FileIgnore.match("frontend/package-lock.json")).toBe(true)
    expect(FileIgnore.match("pnpm-lock.yaml")).toBe(true)
    expect(FileIgnore.match("apps/web/yarn.lock")).toBe(true)
    expect(FileIgnore.match("Cargo.lock")).toBe(true)
    expect(FileIgnore.match("uv.lock")).toBe(true)
    expect(FileIgnore.match("poetry.lock")).toBe(true)
    expect(FileIgnore.match("src/app.ts")).toBe(false)
    expect(FileIgnore.match("content/course.json")).toBe(false)
  })
})

describe("vector database manager (discover, compact, prune, extract, virtual & physical merge)", () => {
  const profile: EmbeddingProfile = {
    provider: "openrouter",
    modelId: "qwen/qwen3-embedding-8b",
    dimension: 8,
  }

  test("discovers, compacts, prunes stale/ignored files, extracts subfolders, and merges virtually & physically", async () => {
    const root = await makeTempDir("kilo-dbmgr-")
    const workspace = path.join(root, "workspace")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")

    await fs.mkdir(path.join(workspace, "projA", "src"), { recursive: true })
    await fs.mkdir(path.join(workspace, "projB", "src"), { recursive: true })
    await fs.writeFile(path.join(workspace, "projA", "src", "main.ts"), "export const a = 1\n")
    await fs.writeFile(path.join(workspace, "projA", "package-lock.json"), "{}\n")
    await fs.writeFile(path.join(workspace, "projB", "src", "index.ts"), "export const b = 2\n")

    // 1. Populate a whole-workspace LanceDB store containing projA (code + lockfile + deleted file) and projB
    const wsStore = new LanceDBVectorStore(workspace, profile.dimension, lanceDir, profile)
    await wsStore.initialize()
    await wsStore.upsertPoints([
      {
        id: "11111111-1111-4111-8111-111111111111",
        vector: [1, 0, 0, 0, 0, 0, 0, 0],
        payload: {
          filePath: "projA/src/main.ts",
          fileHash: "h1",
          codeChunk: "export const a = 1",
          startLine: 1,
          endLine: 1,
        },
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        vector: [0, 1, 0, 0, 0, 0, 0, 0],
        payload: { filePath: "projA/package-lock.json", fileHash: "h2", codeChunk: "{}", startLine: 1, endLine: 1 },
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        vector: [0, 0, 1, 0, 0, 0, 0, 0],
        payload: { filePath: "projA/deleted.ts", fileHash: "h3", codeChunk: "gone", startLine: 1, endLine: 1 },
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        vector: [0, 0, 0, 1, 0, 0, 0, 0],
        payload: {
          filePath: "projB/src/index.ts",
          fileHash: "h4",
          codeChunk: "export const b = 2",
          startLine: 1,
          endLine: 1,
        },
      },
    ])
    await wsStore.markIndexingComplete()
    await wsStore.close()

    const wsCache = new CacheManager(cacheDir, workspace, profile)
    wsCache.updateHash(path.join(workspace, "projA", "src", "main.ts"), "h1")
    wsCache.updateHash(path.join(workspace, "projA", "package-lock.json"), "h2")
    wsCache.updateHash(path.join(workspace, "projA", "deleted.ts"), "h3")
    wsCache.updateHash(path.join(workspace, "projB", "src", "index.ts"), "h4")
    await wsCache.flush()

    // 2. Discover detects whole-workspace DB with accurate counts
    const discovered1 = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    expect(discovered1).toHaveLength(1)
    expect(discovered1[0]!.isWholeWorkspace).toBe(true)
    expect(discovered1[0]!.chunkCount).toBe(4)
    expect(discovered1[0]!.fileCount).toBe(4)
    expect(discovered1[0]!.complete).toBe(true)

    // 3. Extract projA subfolder directly (skipping lockfile and deleted file automatically)
    const extracted = await extractSubfolderDatabase({
      sourceDbPath: discovered1[0]!.dbPath!,
      sourceCachePath: discovered1[0]!.cachePath,
      workspacePath: workspace,
      subfolder: "projA",
      targetCacheDirectory: cacheDir,
      targetLancedbDirectory: lanceDir,
      profile,
      markComplete: true,
    })
    expect(extracted.extractedFiles).toBe(1)
    expect(extracted.extractedChunks).toBe(1)
    expect(extracted.skippedIgnoredFiles).toBe(2)

    // Also extract projB so we can merge projA + projB -> C while keeping A and B intact
    const extractedB = await extractSubfolderDatabase({
      sourceDbPath: discovered1[0]!.dbPath!,
      sourceCachePath: discovered1[0]!.cachePath,
      workspacePath: workspace,
      subfolder: "projB",
      targetCacheDirectory: cacheDir,
      targetLancedbDirectory: lanceDir,
      profile,
      markComplete: true,
    })
    expect(extractedB.extractedFiles).toBe(1)
    expect(extractedB.extractedChunks).toBe(1)

    // 4. Prune whole-workspace store removes package-lock.json & deleted.ts while preserving valid files
    const pruned = await pruneVectorDatabase({
      dbPath: discovered1[0]!.dbPath!,
      cachePath: discovered1[0]!.cachePath,
      unitDir: workspace,
    })
    expect(pruned.removedFiles).toBe(2)
    expect(pruned.removedChunks).toBe(2)

    // Compact runs cleanly without error
    const compacted = await compactVectorDatabase(discovered1[0]!.dbPath!)
    expect(compacted.afterBytes).toBeGreaterThan(0)

    const discovered2 = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const dbA = discovered2.find((d) => d.name === "projA")!
    const dbB = discovered2.find((d) => d.name === "projB")!
    expect(dbA).toBeDefined()
    expect(dbB).toBeDefined()
    expect(dbA.chunkCount).toBe(1)
    expect(dbB.chunkCount).toBe(1)

    // 5. Virtual merge A + B -> C keeps A and B intact and aggregates metrics with zero extra disk
    const virtualMerge = await mergeVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
      name: "A + B Virtual",
      mode: "virtual",
      sources: [dbA, dbB],
    })
    expect(virtualMerge.collection.kind).toBe("virtual")
    expect(virtualMerge.collection.includePaths).toEqual(["projA", "projB"])

    // 6. Physical merge A + B -> C materializes a standalone copy while preserving A and B
    const physicalMerge = await mergeVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
      name: "A + B Snapshot",
      mode: "physical",
      sources: [dbA, dbB],
    })
    expect(physicalMerge.collection.kind).toBe("physical")
    expect(physicalMerge.mergedChunks).toBe(2)
    expect(physicalMerge.mergedFiles).toBe(2)
    expect(physicalMerge.diskBytes).toBeGreaterThan(0)

    // Verify physical snapshot is searchable with workspace-relative paths
    const snapStore = new LanceDBVectorStore(
      workspace,
      profile.dimension,
      lanceDir,
      profile,
      physicalMerge.collection.dbName,
    )
    await snapStore.openExisting()
    const hits = await snapStore.search([1, 0, 0, 0, 0, 0, 0, 0], undefined, 0.5, 5)
    expect(hits.some((h) => h.payload?.filePath === "projA/src/main.ts")).toBe(true)
    const hitsB = await snapStore.search([0, 0, 0, 1, 0, 0, 0, 0], undefined, 0.5, 5)
    expect(hitsB.some((h) => h.payload?.filePath === "projB/src/index.ts")).toBe(true)
    await snapStore.close()

    // Verify all 5 items (2 collections + 3 unit DBs) show up in discovery, and A & B remain intact
    const discovered3 = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    expect(discovered3.find((d) => d.id === virtualMerge.collection.id)?.chunkCount).toBe(2)
    expect(discovered3.find((d) => d.id === physicalMerge.collection.id)?.chunkCount).toBe(2)
    expect(discovered3.find((d) => d.id === dbA.id)?.chunkCount).toBe(1)
    expect(discovered3.find((d) => d.id === dbB.id)?.chunkCount).toBe(1)

    // Reject merging incompatible embedding models
    await expect(
      mergeVectorDatabases({
        cacheDirectory: cacheDir,
        lancedbDirectory: lanceDir,
        workspacePath: workspace,
        name: "Bad Merge",
        mode: "virtual",
        sources: [dbA, { ...dbB, modelId: "other-model" }],
      }),
    ).rejects.toThrow("Cannot merge incompatible embedding models")

    // Delete cleans physical files cleanly
    await deleteVectorDatabaseFiles({ dbPath: dbB.dbPath, cachePath: dbB.cachePath })
    expect((await readCollections(cacheDir)).length).toBe(2)
  }, 30_000)

  test("tryAutoSliceSubfolderDatabase slices locally from whole-workspace & ancestor DBs without re-embedding", async () => {
    const root = await makeTempDir("kilo-autoslice-")
    const workspace = path.join(root, "workspace")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")

    const deepinfraProfile: EmbeddingProfile = {
      provider: "openai-compatible",
      modelId: "Qwen/Qwen3-Embedding-8B",
      dimension: 8,
    }

    await fs.mkdir(path.join(workspace, "AI_Companion", "src"), { recursive: true })
    await fs.mkdir(path.join(workspace, "AI_Companion", "nested"), { recursive: true })
    await fs.mkdir(path.join(workspace, "other_proj"), { recursive: true })
    await fs.writeFile(path.join(workspace, "AI_Companion", "src", "app.py"), "def run(): return 1\n")
    await fs.writeFile(path.join(workspace, "AI_Companion", "src", "data.json"), '{"big": true}\n')
    await fs.writeFile(path.join(workspace, "AI_Companion", "nested", "mod.gd"), "func _ready(): pass\n")
    await fs.writeFile(path.join(workspace, "other_proj", "main.py"), "x = 2\n")

    // Populate complete Whole Workspace DB (deliberately omit cache file to test row-hash backfill)
    const wsStore = new LanceDBVectorStore(workspace, deepinfraProfile.dimension, lanceDir, deepinfraProfile)
    await wsStore.initialize()
    await wsStore.upsertPoints([
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        vector: [1, 0, 0, 0, 0, 0, 0, 0],
        payload: {
          filePath: "AI_Companion/src/app.py",
          fileHash: "hash-app",
          codeChunk: "def run(): return 1",
          startLine: 1,
          endLine: 1,
        },
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        vector: [0, 1, 0, 0, 0, 0, 0, 0],
        payload: {
          filePath: "AI_Companion/src/data.json",
          fileHash: "hash-json",
          codeChunk: '{"big": true}',
          startLine: 1,
          endLine: 1,
        },
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        vector: [0, 0, 1, 0, 0, 0, 0, 0],
        payload: {
          filePath: "AI_Companion/nested/mod.gd",
          fileHash: "hash-gd",
          codeChunk: "func _ready(): pass",
          startLine: 1,
          endLine: 1,
        },
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
        vector: [0, 0, 0, 1, 0, 0, 0, 0],
        payload: {
          filePath: "other_proj/main.py",
          fileHash: "hash-other",
          codeChunk: "x = 2",
          startLine: 1,
          endLine: 1,
        },
      },
    ])
    await wsStore.markIndexingComplete()
    await wsStore.close()

    // 1. Wrong dimension/model finds no matching source
    const wrongDim = await tryAutoSliceSubfolderDatabase({
      workspacePath: workspace,
      subfolder: "AI_Companion",
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      profile: { ...deepinfraProfile, dimension: 16 },
    })
    expect(wrongDim.sliced).toBe(false)
    expect(wrongDim.reason).toBe("no_source")

    // 2. Concurrent auto-slices for the same underscore subfolder deduplicate cleanly and honor fileExtensions
    const [slice1, slice2] = await Promise.all([
      tryAutoSliceSubfolderDatabase({
        workspacePath: workspace,
        subfolder: "AI_Companion",
        cacheDirectory: cacheDir,
        lancedbDirectory: lanceDir,
        profile: deepinfraProfile,
        fileExtensions: [".py", ".gd"],
      }),
      tryAutoSliceSubfolderDatabase({
        workspacePath: workspace,
        subfolder: "AI_Companion",
        cacheDirectory: cacheDir,
        lancedbDirectory: lanceDir,
        profile: deepinfraProfile,
        fileExtensions: [".py", ".gd"],
      }),
    ])
    expect(slice1.sliced).toBe(true)
    expect(slice1.reason).toBe("sliced")
    expect(slice1.extractedFiles).toBe(2)
    expect(slice1.extractedChunks).toBe(2)
    expect(slice1.skippedIgnoredFiles).toBe(1) // data.json excluded by fileExtensions
    expect(slice2).toEqual(slice1)

    // Verify extracted unit DB is searchable and has backfilled file hashes
    const unitDir = path.join(workspace, "AI_Companion")
    const unitStore = new LanceDBVectorStore(unitDir, deepinfraProfile.dimension, lanceDir, deepinfraProfile)
    await unitStore.openExisting()
    const hits = await unitStore.search([1, 0, 0, 0, 0, 0, 0, 0], undefined, 0.5, 5)
    expect(hits.map((h) => h.payload?.filePath)).toEqual(["src/app.py"])
    await unitStore.close()

    const unitCache = new CacheManager(cacheDir, unitDir, deepinfraProfile)
    await unitCache.initialize()
    expect(unitCache.getHash(path.join(unitDir, "src", "app.py"))).toBe("hash-app")
    expect(unitCache.getHash(path.join(unitDir, "nested", "mod.gd"))).toBe("hash-gd")
    expect(unitCache.getHash(path.join(unitDir, "src", "data.json"))).toBeUndefined()

    // 3. Re-running auto-slice never overwrites an existing populated target subfolder DB
    const repeat = await tryAutoSliceSubfolderDatabase({
      workspacePath: workspace,
      subfolder: "AI_Companion",
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      profile: deepinfraProfile,
    })
    expect(repeat.sliced).toBe(false)
    expect(repeat.reason).toBe("target_exists")

    // 4. Nested subfolder auto-slices from closest ancestor unit DB (`AI_Companion`)
    const nestedSlice = await tryAutoSliceSubfolderDatabase({
      workspacePath: workspace,
      subfolder: "AI_Companion/nested",
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      profile: deepinfraProfile,
      fileExtensions: [".gd"],
    })
    expect(nestedSlice.sliced).toBe(true)
    expect(nestedSlice.sourceName).toBe("AI_Companion")
    expect(nestedSlice.extractedFiles).toBe(1)
    expect(nestedSlice.extractedChunks).toBe(1)

    // 5. Incomplete sources are never auto-sliced into partial child folders
    const partialRoot = await makeTempDir("kilo-autoslice-partial-")
    const partialWs = path.join(partialRoot, "ws")
    const partialCache = path.join(partialRoot, "cache")
    const partialLance = path.join(partialCache, "lancedb")
    await fs.mkdir(path.join(partialWs, "scanned"), { recursive: true })
    await fs.mkdir(path.join(partialWs, "unscanned"), { recursive: true })
    await fs.writeFile(path.join(partialWs, "scanned", "a.py"), "a = 1\n")
    await fs.writeFile(path.join(partialWs, "unscanned", "b.py"), "b = 2\n")
    const partialStore = new LanceDBVectorStore(partialWs, deepinfraProfile.dimension, partialLance, deepinfraProfile)
    await partialStore.initialize()
    await partialStore.upsertPoints([
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
        vector: [1, 0, 0, 0, 0, 0, 0, 0],
        payload: { filePath: "scanned/a.py", fileHash: "h-a", codeChunk: "a = 1", startLine: 1, endLine: 1 },
      },
    ])
    await partialStore.close() // indexing_complete remains false

    const emptyPartial = await tryAutoSliceSubfolderDatabase({
      workspacePath: partialWs,
      subfolder: "unscanned",
      cacheDirectory: partialCache,
      lancedbDirectory: partialLance,
      profile: deepinfraProfile,
    })
    expect(emptyPartial.sliced).toBe(false)
    expect(emptyPartial.reason).toBe("incomplete_source")
  })

  test("preserves repeated prefix segments (app/app/main.ts), rejects unsafe dbNames and virtual/out-of-workspace physical merges", async () => {
    const root = await makeTempDir("kilo-dbmgr-edge-")
    const workspace = path.join(root, "workspace")
    const outside = path.join(root, "outside")
    const cacheDir = path.join(root, "cache")
    const lanceDir = path.join(cacheDir, "lancedb")
    const profile: EmbeddingProfile = { provider: "openai-compatible", modelId: "test-model", dimension: 4 }

    const appDir = path.join(workspace, "app")
    const pkgDir = path.join(workspace, "pkg")
    await fs.mkdir(path.join(appDir, "app"), { recursive: true })
    await fs.mkdir(pkgDir, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(appDir, "app", "main.ts"), "export const nested = 1\n")
    await fs.writeFile(path.join(pkgDir, "lib.ts"), "export const lib = 2\n")

    const appStore = new LanceDBVectorStore(appDir, 4, lanceDir, profile)
    await appStore.initialize()
    await appStore.upsertPoints([
      {
        id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
        vector: [1, 0, 0, 0],
        payload: {
          filePath: "app/main.ts",
          fileHash: "h1",
          codeChunk: "export const nested = 1",
          startLine: 1,
          endLine: 1,
        },
      },
    ])
    await appStore.markIndexingComplete()
    await appStore.close()

    const pkgStore = new LanceDBVectorStore(pkgDir, 4, lanceDir, profile)
    await pkgStore.initialize()
    await pkgStore.upsertPoints([
      {
        id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2",
        vector: [0, 1, 0, 0],
        payload: { filePath: "lib.ts", fileHash: "h2", codeChunk: "export const lib = 2", startLine: 1, endLine: 1 },
      },
    ])
    await pkgStore.markIndexingComplete()
    await pkgStore.close()

    const discovered = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const dbApp = discovered.find((d) => d.name === "app")!
    const dbPkg = discovered.find((d) => d.name === "pkg")!

    // Physical merge must prefix `app/main.ts` under unit `app` as `app/app/main.ts`
    const merged = await mergeVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
      name: "Nested Prefix Merge",
      mode: "physical",
      sources: [dbApp, dbPkg],
    })
    const snap = new LanceDBVectorStore(workspace, 4, lanceDir, profile, merged.collection.dbName)
    await snap.openExisting()
    const hits = await snap.search([1, 0, 0, 0], undefined, 0.5, 5)
    expect(hits.some((h) => h.payload?.filePath === "app/app/main.ts")).toBe(true)
    await snap.close()

    // No leftover .staging-* directories
    const lanceEntries = await fs.readdir(lanceDir)
    expect(lanceEntries.some((name) => name.startsWith(".staging-"))).toBe(false)

    // Virtual source cannot be physically merged
    const virt = await mergeVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
      name: "Virt",
      mode: "virtual",
      sources: [dbApp, dbPkg],
    })
    const afterVirt = await discoverVectorDatabases({
      cacheDirectory: cacheDir,
      lancedbDirectory: lanceDir,
      workspacePath: workspace,
    })
    const virtEntry = afterVirt.find((d) => d.id === virt.collection.id)!
    await expect(
      mergeVectorDatabases({
        cacheDirectory: cacheDir,
        lancedbDirectory: lanceDir,
        workspacePath: workspace,
        name: "Invalid Physical",
        mode: "physical",
        sources: [virtEntry, dbPkg],
      }),
    ).rejects.toThrow("virtual")

    // Out-of-workspace source cannot be merged
    await expect(
      mergeVectorDatabases({
        cacheDirectory: cacheDir,
        lancedbDirectory: lanceDir,
        workspacePath: workspace,
        name: "Outside Merge",
        mode: "physical",
        sources: [{ ...dbApp, inWorkspace: false, workspacePath: outside }, dbPkg],
      }),
    ).rejects.toThrow("outside workspace")

    // readCollections filters out unsafe traversal dbNames
    await fs.writeFile(
      path.join(cacheDir, "collections.json"),
      JSON.stringify([
        {
          id: "col-evil",
          name: "Evil",
          kind: "physical",
          workspacePath: workspace,
          includePaths: [],
          dbName: "../escape",
          provider: "openai-compatible",
          modelId: "test-model",
          dimension: 4,
          createdAt: Date.now(),
        },
        {
          id: "col-safe",
          name: "Safe",
          kind: "physical",
          workspacePath: workspace,
          includePaths: [],
          dbName: "safe_db-1.0",
          provider: "openai-compatible",
          modelId: "test-model",
          dimension: 4,
          createdAt: Date.now(),
        },
      ]),
    )
    const collections = await readCollections(cacheDir)
    expect(collections.map((c) => c.id)).toEqual(["col-safe"])
  }, 30_000)
})
