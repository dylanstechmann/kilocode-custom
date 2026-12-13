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
})
