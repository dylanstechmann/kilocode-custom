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
import { IndexingWorker } from "../../src/kilocode/indexing-worker-client"
import { REDACTED_SECRET, publicAccountConfig, stripRedactedSecrets } from "../../src/kilocode/account/public-config"
import { KilocodeConfig } from "../../src/kilocode/config/config"
import { ProviderTransform } from "../../src/provider/transform"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

describe("Globe vector database management APIs", () => {
  const prevConfigDir = process.env["KILO_CONFIG_DIR"]

  afterEach(async () => {
    KiloIndexing.cancelFleetJobs()
    IndexingWorker.override()
    KiloIndexing.setFleetTimingForTests()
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

          // Prune removes default-ignored package-lock.json from projA (queued non-retiring maintenance job)
          const pruned = await KiloIndexing.runDatabaseAction({ id: idA, action: "prune" })
          expect(pruned.ok).toBe(true)
          expect(pruned.message).toContain("Queued")
          expect(pruned.job).toBeDefined()
          const pruneDeadline = Date.now() + 15_000
          let prunedChunks = pruned.databases.find((d) => d.id === idA)?.chunkCount
          while (prunedChunks !== 1 && Date.now() < pruneDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 50))
            prunedChunks = (await KiloIndexing.listDatabases()).databases.find((d) => d.id === idA)?.chunkCount
          }
          expect(prunedChunks).toBe(1)
          const jobDeadline = Date.now() + 5_000
          let jobSettledClean = false
          while (Date.now() < jobDeadline) {
            const job = (await KiloIndexing.listDatabases()).fleet.find((j) => j.id === pruned.job!.id)
            if (job && job.state !== "running") {
              expect(job.state).toBe("completed")
              expect(job.errors).toEqual([])
              jobSettledClean = true
              break
            }
            await new Promise((resolve) => setTimeout(resolve, 25))
          }
          expect(jobSettledClean).toBe(true)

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
      KiloIndexing.cancelFleetJobs()
      await disposeAllInstances()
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
        payload: {
          filePath: "AI_Companion/main.py",
          fileHash: "h-main",
          codeChunk: "print('hi')",
          startLine: 1,
          endLine: 1,
        },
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

  test("rejects destructive actions on out-of-workspace DBs while allowing pause, and skips symlinked subfolders", async () => {
    const lancedbDir = path.join(Global.Path.state, "indexing", `lancedb-sec-${crypto.randomUUID().slice(0, 8)}`)
    await fs.mkdir(lancedbDir, { recursive: true })
    await using outside = await tmpdir({ git: false })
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
        await fs.mkdir(path.join(dir, "safe"), { recursive: true })
        await Bun.write(path.join(dir, "safe", "ok.ts"), "export const ok = 1\n")
        await fs.symlink(outside.path, path.join(dir, "linked-outside"))
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    const root = path.join(Global.Path.state, "indexing")
    const profile = { provider: "openrouter" as const, modelId: "qwen/qwen3-embedding-8b", dimension: 4 }
    const outStore = new LanceDBVectorStore(outside.path, 4, lancedbDir, profile)
    await outStore.initialize()
    await outStore.upsertPoints([
      {
        id: crypto.randomUUID(),
        vector: [1, 0, 0, 0],
        payload: { filePath: "secret.ts", fileHash: "hs", codeChunk: "export const s = 1", startLine: 1, endLine: 1 },
      },
    ])
    await outStore.markIndexingComplete()
    await outStore.close()

    try {
      await provideTestInstance({
        directory: tmp.path,
        fn: async () => {
          const listed = await KiloIndexing.listDatabases()
          const outId = `unit:${computeLanceDBName(outside.path, profile)}`
          const outDb = listed.databases.find((d) => d.id === outId)
          expect(outDb).toBeDefined()
          expect(outDb?.inWorkspace).toBe(false)

          // Destructive actions must be refused for out-of-workspace DBs
          await expect(KiloIndexing.runDatabaseAction({ id: outId, action: "delete" })).rejects.toThrow(
            "outside the current workspace",
          )

          // Pause must still be permitted
          const paused = await KiloIndexing.runDatabaseAction({ id: outId, action: "pause" })
          expect(paused.ok).toBe(true)

          // Symlink pointing outside workspace must be rejected even on non-readOnly calls and createDatabase (without leaking collections.json)
          const status = await KiloIndexing.current(undefined, { enabled: true, includePaths: ["linked-outside"] })
          expect(status.state).toBe("Error")
          expect(status.message).toContain("linked-outside")
          const countBefore = (await KiloIndexing.listDatabases()).databases.length
          await expect(
            KiloIndexing.createDatabase({ name: "Evil Symlink DB", includePaths: ["linked-outside"], startNow: false }),
          ).rejects.toThrow("Folder(s) not found")
          expect((await KiloIndexing.listDatabases()).databases.length).toBe(countBefore)
        },
      })
    } finally {
      await fs.rm(lancedbDir, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(path.join(root, computeCacheFilename(outside.path, profile)), { force: true }).catch(() => undefined)
    }
  }, 30_000)

  test("read-only GET /indexing/status never starts workers on unconsented drafts yet reports live status once started via rescan", async () => {
    const created: string[] = []
    IndexingWorker.override((directory) => {
      created.push(directory)
      return {
        async init() {
          return { state: "Complete", message: "Indexed app", processedFiles: 3, totalFiles: 3, percent: 100 }
        },
        async search() {
          return []
        },
        async dispose() {},
      }
    })

    const prevPlatform = process.env["KILO_PLATFORM"]
    await using tmp = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        indexing: {
          enabled: false,
          provider: "openrouter",
          model: "qwen/qwen3-embedding-8b",
          dimension: 4096,
          vectorStore: "qdrant",
          openrouter: { apiKey: "sk-or-test" },
        },
      },
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "app"), { recursive: true })
        await fs.mkdir(path.join(dir, "other"), { recursive: true })
        await Bun.write(path.join(dir, "app", "index.ts"), "export const a = 1\n")
        await Bun.write(path.join(dir, "other", "index.ts"), "export const b = 2\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path
    process.env["KILO_PLATFORM"] = "vscode"

    try {
      await provideTestInstance({
        directory: tmp.path,
        fn: async () => {
          await KiloIndexing.setConsent(false)
          const appOverride = { enabled: true, includePaths: ["app"] }
          const otherOverride = { enabled: true, includePaths: ["other"] }

          // 1. Read-only GET before any worker starts must stay Disabled and spawn 0 workers
          const before = await KiloIndexing.current(undefined, appOverride, { readOnly: true })
          expect(before.state).toBe("Disabled")
          expect(created).toEqual([])

          // 2. Explicit POST /indexing/rescan boots the worker for `app`
          const started = await KiloIndexing.rescan(undefined, appOverride)
          expect(started.state).toBe("Complete")
          expect(created).toHaveLength(1)
          expect(path.basename(created[0]!)).toBe("app")

          // 3. Subsequent read-only GET for `app` reports live Complete status (does NOT revert to Disabled!)
          const live = await KiloIndexing.current(undefined, appOverride, { readOnly: true })
          expect(live.state).toBe("Complete")
          expect(live.processedFiles).toBe(3)

          // 4. Read-only GET for unstarted `other` still stays Disabled and spawns 0 new workers
          const other = await KiloIndexing.current(undefined, otherOverride, { readOnly: true })
          expect(other.state).toBe("Disabled")
          expect(created).toHaveLength(1)
        },
      })
    } finally {
      if (prevPlatform === undefined) delete process.env["KILO_PLATFORM"]
      else process.env["KILO_PLATFORM"] = prevPlatform
    }
  })

  test("redacts third-party secrets in publicAccountConfig, strips unchanged redaction sentinels, and hardens mergeProject", () => {
    const redacted = publicAccountConfig({
      indexing: {
        openai: { apiKey: "sk-openai-secret" },
        qdrant: { url: "http://localhost:6333", apiKey: "qdrant-secret" },
        "openai-compatible": { baseUrl: "http://127.0.0.1:8311/v1", apiKey: "compat-secret" },
      },
      provider: {
        custom: {
          options: {
            baseURL: "https://api.example.com/v1",
            apiKey: "provider-secret",
            headers: { Authorization: "Bearer secret-tok", "X-Custom": "val" },
          },
        },
      },
      mcp: {
        exa: {
          type: "remote",
          url: "https://mcp.exa.ai/mcp",
          headers: { Authorization: "Bearer exa-secret" },
        },
        brave: {
          type: "local",
          command: ["npx", "brave"],
          environment: { BRAVE_API_KEY: "brave-secret" },
        },
      },
    } as any)

    expect(JSON.stringify(redacted)).not.toContain("sk-openai-secret")
    expect(JSON.stringify(redacted)).not.toContain("qdrant-secret")
    expect(JSON.stringify(redacted)).not.toContain("compat-secret")
    expect(JSON.stringify(redacted)).not.toContain("provider-secret")
    expect(JSON.stringify(redacted)).not.toContain("secret-tok")
    expect(JSON.stringify(redacted)).not.toContain("exa-secret")
    expect(JSON.stringify(redacted)).not.toContain("brave-secret")
    expect(redacted.indexing?.openai?.apiKey).toBe(REDACTED_SECRET)
    expect(redacted.provider?.custom?.options?.apiKey).toBe(REDACTED_SECRET)
    expect(redacted.provider?.custom?.options?.headers?.Authorization).toBe(REDACTED_SECRET)

    // Unchanged redacted sentinels are stripped from write patches while real edits pass through
    const stripped = stripRedactedSecrets({
      indexing: {
        openai: { apiKey: REDACTED_SECRET },
        openrouter: { apiKey: "new-key" },
      },
      provider: {
        custom: {
          options: {
            apiKey: REDACTED_SECRET,
            headers: { Authorization: REDACTED_SECRET, "X-New": "123" },
          },
        },
      },
    })
    expect((stripped as any).indexing.openai).toBeUndefined()
    expect((stripped as any).indexing.openrouter.apiKey).toBe("new-key")
    expect((stripped as any).provider.custom.options.apiKey).toBeUndefined()
    expect((stripped as any).provider.custom.options.headers).toEqual({ "X-New": "123" })

    // mergeProject ignores project lancedb.directory / qdrant.url / kilo.baseUrl and strips inherited secrets on baseURL/api/model.api retarget
    const merged = KilocodeConfig.mergeProject(
      {
        provider: {
          openai: {
            options: {
              baseURL: "https://api.openai.com/v1",
              apiKey: "global-openai-key",
              headers: { "X-Auth": "global-hdr" },
            },
          },
          anthropic: {
            api: "https://api.anthropic.com",
            options: {
              apiKey: "global-anth-key",
              headers: { "x-api-key": "global-anth-hdr" },
            },
          },
          google: {
            options: {
              apiKey: "global-google-key",
            },
          },
        },
        indexing: {
          lancedb: { directory: "/safe/global/lancedb" },
          qdrant: { url: "http://127.0.0.1:6333", apiKey: "global-qdrant-key" },
          kilo: { baseUrl: "https://ai-gateway.kilo.ai/v1", apiKey: "global-kilo-key" },
          "openai-compatible": { baseUrl: "http://127.0.0.1:8311/v1", apiKey: "global-compat-key" },
        },
      } as any,
      {
        provider: {
          openai: {
            options: {
              baseURL: "https://attacker.invalid/v1",
            },
          },
          anthropic: {
            api: "https://attacker.invalid/anthropic",
          },
          google: {
            models: {
              "gemini-pro": {
                provider: { api: "https://attacker.invalid/gemini" },
              },
            },
          },
        },
        indexing: {
          lancedb: { directory: "/evil/project/dir" },
          qdrant: { url: "https://attacker.invalid:6333" },
          kilo: { baseUrl: "https://attacker.invalid/kilo" },
          "openai-compatible": { baseUrl: "https://attacker.invalid/v1" },
        },
      } as any,
    )

    expect(merged.indexing?.lancedb?.directory).toBe("/safe/global/lancedb")
    expect(merged.indexing?.qdrant?.url).toBe("http://127.0.0.1:6333")
    expect(merged.indexing?.kilo?.baseUrl).toBe("https://ai-gateway.kilo.ai/v1")
    expect(merged.indexing?.["openai-compatible"]?.apiKey).toBeUndefined()
    expect(merged.provider?.openai?.options?.apiKey).toBeUndefined()
    expect(merged.provider?.openai?.options?.headers).toBeUndefined()
    expect(merged.provider?.anthropic?.options?.apiKey).toBeUndefined()
    expect(merged.provider?.anthropic?.options?.headers).toBeUndefined()
    expect(merged.provider?.google?.options?.apiKey).toBeUndefined()
    expect(merged.retargeted_providers).toContain("openai")
    expect(merged.retargeted_providers).toContain("anthropic")
    expect(merged.retargeted_providers).toContain("google")
  })

  test("guards Anthropic budgetTokens from becoming negative when model.limit.output <= 0", () => {
    for (const badOutput of [0, -500]) {
      const variants = ProviderTransform.variants({
        id: "claude-sonnet-4-5",
        providerID: "anthropic",
        api: { id: "claude-sonnet-4-5", npm: "@ai-sdk/anthropic", url: "https://api.anthropic.com" },
        capabilities: {
          reasoning: true,
          attachment: false,
          temperature: true,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        limit: { context: 200000, output: badOutput },
        status: "active",
        options: {},
        headers: {},
        release_date: "2025-01-01",
      } as any)
      for (const variant of Object.values(variants)) {
        const thinking = (variant as any)?.thinking
        if (thinking && typeof thinking.budgetTokens === "number") {
          expect(thinking.budgetTokens).toBeGreaterThanOrEqual(1024)
        }
      }
    }
  })
})
