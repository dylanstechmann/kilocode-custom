import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { LanceDBVectorStore } from "../../../../src/indexing/vector-store/lancedb-vector-store"

const dirs: string[] = []
const stores: LanceDBVectorStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("LanceDBVectorStore embedding profiles", () => {
  test("reuses independent indexes when switching between models", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-lancedb-profiles-"))
    dirs.push(dir)
    const workspace = path.join(dir, "workspace")
    fs.mkdirSync(workspace)
    const indexes = path.join(dir, "indexes")
    const a = { provider: "openai", modelId: "model-a", dimension: 2 } as const
    const b = { provider: "openai", modelId: "model-b", dimension: 2 } as const
    const create = (profile: typeof a | typeof b) => {
      const store = new LanceDBVectorStore(workspace, 2, indexes, profile)
      stores.push(store)
      return store
    }
    const point = (filePath: string) => ({
      id: "123e4567-e89b-12d3-a456-426614174000",
      vector: [0.1, 0.2],
      payload: { filePath, fileHash: "hash", codeChunk: "code", startLine: 1, endLine: 1 },
    })

    const first = create(a)
    expect(await first.initialize()).toBe(true)
    await first.upsertPoints([point("a.ts")])
    await first.markIndexingComplete()
    await first.close()

    const second = create(b)
    expect(second["dbPath"]).not.toBe(first["dbPath"])
    expect(await second.initialize()).toBe(true)
    await second.upsertPoints([point("b.ts")])
    await second.markIndexingComplete()
    await second.close()

    const restoredA = create(a)
    expect(await restoredA.initialize()).toBe(false)
    expect(await restoredA.hasIndexedData()).toBe(true)
    expect((await restoredA.search([0.1, 0.2])).map((result) => result.payload.filePath)).toEqual(["a.ts"])

    const restoredB = create(b)
    expect(await restoredB.initialize()).toBe(false)
    expect(await restoredB.hasIndexedData()).toBe(true)
    expect((await restoredB.search([0.1, 0.2])).map((result) => result.payload.filePath)).toEqual(["b.ts"])
  })
})
