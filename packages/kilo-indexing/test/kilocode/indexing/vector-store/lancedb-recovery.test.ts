import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { LanceDBVectorStore } from "../../../../src/indexing/vector-store/lancedb-vector-store"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("LanceDBVectorStore corruption recovery", () => {
  test("rebuilds when the newest manifest is a zero-byte file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-lancedb-recovery-"))
    dirs.push(dir)
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace)
    const store = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), {
      provider: "openai",
      modelId: "text-embedding-3-small",
      dimension: 2,
    })
    const point = {
      id: "123e4567-e89b-12d3-a456-426614174000",
      vector: [0.1, 0.2],
      payload: { filePath: "a.ts", fileHash: "hash", codeChunk: "code", startLine: 1, endLine: 1 },
    }

    try {
      expect(await store.initialize()).toBe(true)
      await store.upsertPoints([point])
      await store.markIndexingComplete()
      await store.close()

      const versions = path.join(store["dbPath"], "vector.lance", "_versions")
      const latest = fs
        .readdirSync(versions)
        .filter((name) => name.endsWith(".manifest"))
        .sort()
        .at(0)
      expect(latest).toBeDefined()
      fs.truncateSync(path.join(versions, latest!), 0)

      expect(await store.initialize()).toBe(true)
      expect(await store.hasIndexedData()).toBe(false)
      await store.upsertPoints([point])
      expect(await store.search([0.1, 0.2])).toHaveLength(1)
    } finally {
      await store.close()
    }
  })

  test("enforces directoryPrefix path boundaries against real LanceDB", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-lancedb-prefix-"))
    dirs.push(dir)
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace)
    const store = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), {
      provider: "openai",
      modelId: "text-embedding-3-small",
      dimension: 2,
    })

    try {
      await store.initialize()
      await store.upsertPoints(
        [
          {
            id: "123e4567-e89b-12d3-a456-426614174001",
            vector: [1, 0],
            payload: { filePath: "proj/a.ts", fileHash: "h1", codeChunk: "a", startLine: 1, endLine: 1 },
          },
          {
            id: "123e4567-e89b-12d3-a456-426614174002",
            vector: [1, 0],
            payload: { filePath: "proj/sub/b.ts", fileHash: "h2", codeChunk: "b", startLine: 1, endLine: 1 },
          },
          {
            id: "123e4567-e89b-12d3-a456-426614174003",
            vector: [1, 0],
            payload: { filePath: "proj-2/c.ts", fileHash: "h3", codeChunk: "c", startLine: 1, endLine: 1 },
          },
        ],
        { skipDelete: true },
      )

      const results = await store.search([1, 0], "proj", 0, 10)
      expect(results.map((r) => r.payload?.filePath).sort()).toEqual(["proj/a.ts", "proj/sub/b.ts"])

      const trailingSlash = await store.search([1, 0], "./proj/", 0, 10)
      expect(trailingSlash.map((r) => r.payload?.filePath).sort()).toEqual(["proj/a.ts", "proj/sub/b.ts"])
    } finally {
      await store.close()
    }
  })

  test("distinguishes empty, partial, and complete states across restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-lancedb-state-"))
    dirs.push(dir)
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace)
    const profile = {
      provider: "openai" as const,
      modelId: "text-embedding-3-small",
      dimension: 2,
    }
    const store = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), profile)

    try {
      await store.initialize()
      expect(await store.getIndexingState()).toBe("empty")

      await store.markIndexingIncomplete()
      await store.upsertPoints(
        [
          {
            id: "123e4567-e89b-12d3-a456-426614174010",
            vector: [0.5, 0.5],
            payload: { filePath: "a.ts", fileHash: "h1", codeChunk: "a", startLine: 1, endLine: 1 },
          },
        ],
        { skipDelete: true },
      )
      await store.close()

      const reopened = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), profile)
      try {
        expect(await reopened.initialize()).toBe(false)
        expect(await reopened.getIndexingState()).toBe("partial")
        expect(await reopened.hasIndexedData()).toBe(false)

        await reopened.markIndexingComplete()
        expect(await reopened.getIndexingState()).toBe("complete")
        expect(await reopened.hasIndexedData()).toBe(true)
      } finally {
        await reopened.close()
      }
    } finally {
      await store.close()
    }
  })

  test("bulk scan defers compaction and compacts cleanly at endBulkWrite", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-lancedb-bulk-"))
    dirs.push(dir)
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace)
    const store = new LanceDBVectorStore(workspace, 4, path.join(dir, "indexes"), {
      provider: "openai",
      modelId: "text-embedding-3-small",
      dimension: 4,
    })

    try {
      await store.initialize()
      store.beginBulkWrite()
      for (let i = 0; i < 30; i += 1) {
        const hex = i.toString(16).padStart(12, "0")
        await store.upsertPoints(
          [
            {
              id: `123e4567-e89b-12d3-a456-${hex}`,
              vector: [1, 0, 0, 0],
              payload: {
                filePath: `src/file-${i}.ts`,
                fileHash: `hash-${i}`,
                codeChunk: `export const v${i} = ${i}`,
                startLine: 1,
                endLine: 1,
              },
            },
          ],
          { skipDelete: true },
        )
      }
      await store.endBulkWrite({ compact: true })
      await store.markIndexingComplete()

      const results = await store.search([1, 0, 0, 0], undefined, 0, 50)
      expect(results).toHaveLength(30)
    } finally {
      await store.close()
    }
  })

  test("detects zero-byte corruption in openExisting, getIndexingState, search, and upsertPoints", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-lancedb-corrupt-ops-"))
    dirs.push(dir)
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace)
    const profile = {
      provider: "openai" as const,
      modelId: "text-embedding-3-small",
      dimension: 2,
    }
    const store = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), profile)
    const point = {
      id: "123e4567-e89b-12d3-a456-426614174099",
      vector: [0.3, 0.7],
      payload: { filePath: "x.ts", fileHash: "hx", codeChunk: "code", startLine: 1, endLine: 1 },
    }

    try {
      await store.initialize()
      await store.upsertPoints([point])
      await store.markIndexingComplete()
      await store.close()

      // Truncate newest metadata manifest (LanceDB v2 names newest first lexicographically) -> openExisting must report corrupt baseline
      const metaVersions = path.join(store["dbPath"], "metadata.lance", "_versions")
      const latestMeta = fs
        .readdirSync(metaVersions)
        .filter((name) => name.endsWith(".manifest"))
        .sort()
        .at(0)
      expect(latestMeta).toBeDefined()
      fs.truncateSync(path.join(metaVersions, latestMeta!), 0)

      const baseline = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), profile)
      await expect(baseline.openExisting()).rejects.toThrow(/corrupt/i)

      // getIndexingState on a store whose metadata manifest is zero-byte must reset & rebuild cleanly as "empty"
      const stateCheck = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), profile)
      try {
        expect(await stateCheck.getIndexingState()).toBe("empty")
      } finally {
        await stateCheck.close()
      }

      // Store was already cleanly rebuilt by stateCheck.getIndexingState() above;
      // open it, then inject corruption during optimizeTable -> search resets & rejects.
      const fresh = new LanceDBVectorStore(workspace, 2, path.join(dir, "indexes"), profile)
      try {
        expect(await fresh.initialize()).toBe(false)
        await fresh.upsertPoints([point])
        const origOptimize = fresh["table"]!.optimize.bind(fresh["table"])
        fresh["table"]!.optimize = async () => {
          throw new Error("Invalid range 0..0 for object of size 0 bytes")
        }
        await fresh.optimizeTable()
        fresh["table"]!.optimize = origOptimize

        await expect(fresh.search([0.3, 0.7])).rejects.toThrow(/corrupt/i)
        expect(fs.existsSync(fresh["dbPath"])).toBe(false)

        // Re-initialize and verify upsertPoints resets & rejects when hitting a zero-byte error
        expect(await fresh.initialize()).toBe(true)
        fresh["table"]!.add = async () => {
          throw new Error("Invalid range 0..0 for object of size 0 bytes")
        }
        await expect(fresh.upsertPoints([point], { skipDelete: true })).rejects.toThrow(/corrupt/i)
        expect(fs.existsSync(fresh["dbPath"])).toBe(false)

        // Re-initialize and verify getIndexedFilePaths + deletePointsByMultipleFilePaths handle corruption cleanly
        expect(await fresh.initialize()).toBe(true)
        await fresh.upsertPoints([point], { skipDelete: true })
        expect(await fresh.getIndexedFilePaths()).toEqual(new Set(["x.ts"]))
        fresh["table"]!.delete = async () => {
          throw new Error("Invalid range 0..0 for object of size 0 bytes")
        }
        await expect(fresh.deletePointsByMultipleFilePaths(["x.ts"])).rejects.toThrow(/corrupt/i)
        expect(fs.existsSync(fresh["dbPath"])).toBe(false)
      } finally {
        await fresh.close()
      }
    } finally {
      await store.close()
    }
  })
})
