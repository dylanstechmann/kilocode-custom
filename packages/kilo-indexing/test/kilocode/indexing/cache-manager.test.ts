import { describe, expect, test } from "bun:test"
import { mkdtemp } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { CacheManager } from "../../../src/indexing/cache-manager"

describe("CacheManager", () => {
  test("flushes a stable signature used to detect baseline changes", async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), "index-cache-"))
    const workspace = path.join(cacheDir, "workspace")
    const first = new CacheManager(cacheDir, workspace)
    await first.initialize()
    first.seedHashes({
      [path.join(workspace, "b.ts")]: "b",
      [path.join(workspace, "a.ts")]: "a",
    })
    await first.flush()

    const second = new CacheManager(cacheDir, workspace)
    await second.initialize()
    expect(second.signature()).toBe(first.signature())

    second.updateHash(path.join(workspace, "a.ts"), "changed")
    expect(second.signature()).not.toBe(first.signature())
  })

  test("keeps file-hash caches independent for each embedding profile", async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), "index-cache-profiles-"))
    const workspace = path.join(cacheDir, "workspace")
    const file = path.join(workspace, "a.ts")
    const a = { provider: "openai", modelId: "model-a", dimension: 1536 } as const
    const b = { provider: "openai", modelId: "model-b", dimension: 1536 } as const
    const first = new CacheManager(cacheDir, workspace, a)
    await first.initialize()
    first.updateHash(file, "model-a-hash")
    await first.flush()

    const second = new CacheManager(cacheDir, workspace, b)
    await second.initialize()
    expect(second.getHash(file)).toBeUndefined()
    second.updateHash(file, "model-b-hash")
    await second.flush()

    const restored = new CacheManager(cacheDir, workspace, a)
    await restored.initialize()
    expect(restored.getHash(file)).toBe("model-a-hash")
    expect(second.getHash(file)).toBe("model-b-hash")
  })
})
