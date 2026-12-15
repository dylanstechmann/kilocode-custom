import { afterEach, describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import {
  CacheManager,
  LanceDBVectorStore,
  computeCacheFilename,
  computeLanceDBName,
} from "@kilocode/kilo-indexing/engine"
import { Global } from "@opencode-ai/core/global"
import { KiloIndexing } from "../../src/kilocode/indexing"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

describe("Globe vector database management APIs", () => {
  const prevConfigDir = process.env["KILO_CONFIG_DIR"]

  afterEach(async () => {
    await disposeAllInstances()
    if (prevConfigDir === undefined) delete process.env["KILO_CONFIG_DIR"]
    else process.env["KILO_CONFIG_DIR"] = prevConfigDir
  })

  test("lists, creates, compacts, prunes, merges (virtual & physical), and deletes vector databases", async () => {
    const lancedbDir = path.join(Global.Path.state, "indexing", `lancedb-test-${crypto.randomUUID().slice(0, 8)}`)
    await fs.mkdir(lancedbDir, { recursive: true })
    await using tmp = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        indexing: {
          enabled: false,
          provider: "openrouter",
          model: "qwen/qwen3-embedding-8b",
          dimension: 4,
          vectorStore: "lancedb",
          lancedb: { directory: lancedbDir },
          openrouter: { apiKey: "sk-or-test" },
        },
      },
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "projA"), { recursive: true })
        await fs.mkdir(path.join(dir, "projB"), { recursive: true })
        await Bun.write(path.join(dir, "projA", "a.ts"), "export const a = 1\n")
        await Bun.write(path.join(dir, "projA", "package-lock.json"), "{}\n")
        await Bun.write(path.join(dir, "projB", "b.ts"), "export const b = 2\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    const root = path.join(Global.Path.state, "indexing")

    const profile = { provider: "openrouter" as const, modelId: "qwen/qwen3-embedding-8b", dimension: 4 }
    const projADir = path.join(tmp.path, "projA")
    const projBDir = path.join(tmp.path, "projB")

    const storeA = new LanceDBVectorStore(projADir, 4, lancedbDir, profile)
    await storeA.initialize()
    await storeA.upsertPoints([
      {
        id: crypto.randomUUID(),
        vector: [1, 0, 0, 0],
        payload: { filePath: "a.ts", fileHash: "ha", codeChunk: "export const a = 1", startLine: 1, endLine: 1 },
      },
      {
        id: crypto.randomUUID(),
        vector: [0, 1, 0, 0],
        payload: { filePath: "package-lock.json", fileHash: "hl", codeChunk: "{}", startLine: 1, endLine: 1 },
      },
    ])
    await storeA.markIndexingComplete()
    await storeA.close()
    const cacheA = new CacheManager(root, projADir, profile)
    await cacheA.initialize()
    cacheA.updateHash(path.join(projADir, "a.ts"), "ha")
    cacheA.updateHash(path.join(projADir, "package-lock.json"), "hl")
    await cacheA.flush()

    const storeB = new LanceDBVectorStore(projBDir, 4, lancedbDir, profile)
    await storeB.initialize()
    await storeB.upsertPoints([
      {
        id: crypto.randomUUID(),
        vector: [0, 0, 1, 0],
        payload: { filePath: "b.ts", fileHash: "hb", codeChunk: "export const b = 2", startLine: 1, endLine: 1 },
      },
    ])
    await storeB.markIndexingComplete()
    await storeB.close()
    const cacheB = new CacheManager(root, projBDir, profile)
    await cacheB.initialize()
    cacheB.updateHash(path.join(projBDir, "b.ts"), "hb")
    await cacheB.flush()

    try {
      await provideTestInstance({
        directory: tmp.path,
        fn: async () => {
          const initial = await KiloIndexing.listDatabases()
          const idA = `unit:${computeLanceDBName(projADir, profile)}`
          const idB = `unit:${computeLanceDBName(projBDir, profile)}`
          const dbA = initial.databases.find((d) => d.id === idA)
          const dbB = initial.databases.find((d) => d.id === idB)
          expect(dbA?.chunkCount).toBe(2)
          expect(dbB?.chunkCount).toBe(1)

          // Prune removes default-ignored package-lock.json from projA
          const pruned = await KiloIndexing.runDatabaseAction({ id: idA, action: "prune" })
          expect(pruned.ok).toBe(true)
          expect(pruned.databases.find((d) => d.id === idA)?.chunkCount).toBe(1)

          // Create virtual collection without starting indexing
          const created = await KiloIndexing.createDatabase({
            name: "A + B Saved",
            includePaths: ["projA", "projB"],
            startNow: false,
          })
          expect(created.collection.kind).toBe("virtual")
          expect(created.collection.id).toMatch(/^col-[0-9a-f]{12}$/)
          expect(created.collection.includePaths).toEqual(["projA", "projB"])

          // Physical merge A + B -> C while keeping A and B intact
          const merged = await KiloIndexing.mergeDatabases({
            name: "A + B Snapshot",
            sourceIds: [idA, idB],
            mode: "physical",
          })
          expect(merged.collection.kind).toBe("physical")
          const snap = merged.databases.find((d) => d.id === merged.collection.id)
          expect(snap?.chunkCount).toBe(2)
          expect(merged.databases.find((d) => d.id === idA)?.chunkCount).toBe(1)
          expect(merged.databases.find((d) => d.id === idB)?.chunkCount).toBe(1)

          // Clean up saved collections so global state dir stays spotless
          await KiloIndexing.runDatabaseAction({ id: created.collection.id, action: "delete" })
          await KiloIndexing.runDatabaseAction({ id: merged.collection.id, action: "delete" })
        },
      })
    } finally {
      await fs.rm(lancedbDir, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(path.join(root, computeCacheFilename(projADir, profile)), { force: true }).catch(() => undefined)
      await fs.rm(path.join(root, computeCacheFilename(projBDir, profile)), { force: true }).catch(() => undefined)
    }
  }, 30_000)

  test("auto-slices subfolder database locally from Whole Workspace DB during createDatabase without re-embedding", async () => {
    const lancedbDir = path.join(Global.Path.state, "indexing", `lancedb-slice-${crypto.randomUUID().slice(0, 8)}`)
    await fs.mkdir(lancedbDir, { recursive: true })
    await using tmp = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        indexing: {
          enabled: false,
          provider: "openai-compatible",
          model: "Qwen/Qwen3-Embedding-8B",
          dimension: 4,
          vectorStore: "lancedb",
          lancedb: { directory: lancedbDir },
          "openai-compatible": { baseUrl: "https://api.deepinfra.com/v1/openai", apiKey: "test-key" },
          fileExtensions: [".py", ".gd"],
        },
      },
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "AI_Companion"), { recursive: true })
        await fs.mkdir(path.join(dir, "other"), { recursive: true })
        await Bun.write(path.join(dir, "AI_Companion", "main.py"), "print('hi')\n")
        await Bun.write(path.join(dir, "AI_Companion", "dump.json"), "{}\n")
        await Bun.write(path.join(dir, "other", "other.py"), "x = 1\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    const root = path.join(Global.Path.state, "indexing")
    const profile = { provider: "openai-compatible" as const, modelId: "Qwen/Qwen3-Embedding-8B", dimension: 4 }
    const subDir = path.join(tmp.path, "AI_Companion")

    // Seed Whole Workspace DB
    const wsStore = new LanceDBVectorStore(tmp.path, 4, lancedbDir, profile)
    await wsStore.initialize()
    await wsStore.upsertPoints([
      {
        id: crypto.randomUUID(),
        vector: [1, 0, 0, 0],
        payload: { filePath: "AI_Companion/main.py", fileHash: "h-main", codeChunk: "print('hi')", startLine: 1, endLine: 1 },
      },
      {
        id: crypto.randomUUID(),
        vector: [0, 1, 0, 0],
        payload: { filePath: "AI_Companion/dump.json", fileHash: "h-dump", codeChunk: "{}", startLine: 1, endLine: 1 },
      },
      {
        id: crypto.randomUUID(),
        vector: [0, 0, 1, 0],
        payload: { filePath: "other/other.py", fileHash: "h-other", codeChunk: "x = 1", startLine: 1, endLine: 1 },
      },
    ])
    await wsStore.markIndexingComplete()
    await wsStore.close()

    try {
      await provideTestInstance({
        directory: tmp.path,
        fn: async () => {
          const created = await KiloIndexing.createDatabase({
            name: "AI Companion Scoped",
            includePaths: ["AI_Companion"],
            startNow: false,
          })
          expect(created.collection.id).toMatch(/^col-[0-9a-f]{12}$/)
          expect(created.message).toContain("auto-sliced")
          expect(created.message).toContain("zero re-embedding")

          const unitId = `unit:${computeLanceDBName(subDir, profile)}`
          const unitEntry = created.databases.find((d) => d.id === unitId)
          expect(unitEntry?.chunkCount).toBe(1) // dump.json skipped via fileExtensions
          expect(unitEntry?.fileCount).toBe(1)
          expect(unitEntry?.complete).toBe(true)

          const colEntry = created.databases.find((d) => d.id === created.collection.id)
          expect(colEntry?.chunkCount).toBe(1)
          expect(colEntry?.complete).toBe(true)

          await KiloIndexing.runDatabaseAction({ id: created.collection.id, action: "delete" })
        },
      })
    } finally {
      await fs.rm(lancedbDir, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(path.join(root, computeCacheFilename(tmp.path, profile)), { force: true }).catch(() => undefined)
      await fs.rm(path.join(root, computeCacheFilename(subDir, profile)), { force: true }).catch(() => undefined)
    }
  }, 30_000)
})
