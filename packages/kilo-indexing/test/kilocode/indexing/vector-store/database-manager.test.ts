import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import {
  BATCH_PROCESSING_CONCURRENCY,
  BATCH_SEGMENT_THRESHOLD,
  CODEBASE_INDEX_DEFAULTS,
  DEFAULT_SCANNER_CONCURRENCY,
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
  test("uses faster default batch size and concurrency", () => {
    expect(CODEBASE_INDEX_DEFAULTS.DEFAULT_EMBEDDING_BATCH_SIZE).toBe(150)
    expect(BATCH_SEGMENT_THRESHOLD).toBe(150)
    expect(DEFAULT_SCANNER_CONCURRENCY).toBe(20)
    expect(BATCH_PROCESSING_CONCURRENCY).toBe(20)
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
        payload: { filePath: "projA/src/main.ts", fileHash: "h1", codeChunk: "export const a = 1", startLine: 1, endLine: 1 },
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
        payload: { filePath: "projB/src/index.ts", fileHash: "h4", codeChunk: "export const b = 2", startLine: 1, endLine: 1 },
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
    const discovered1 = await discoverVectorDatabases({ cacheDirectory: cacheDir, lancedbDirectory: lanceDir, workspacePath: workspace })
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

    const discovered2 = await discoverVectorDatabases({ cacheDirectory: cacheDir, lancedbDirectory: lanceDir, workspacePath: workspace })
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
    const discovered3 = await discoverVectorDatabases({ cacheDirectory: cacheDir, lancedbDirectory: lanceDir, workspacePath: workspace })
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
  })
})
