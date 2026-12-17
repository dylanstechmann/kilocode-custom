import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import type { Config } from "../../src/config/config"
import { KiloIndexing } from "../../src/kilocode/indexing"
import { IndexingWorker } from "../../src/kilocode/indexing-worker-client"
import { SESSION_INDEXING_METADATA_KEY } from "../../src/kilocode/session-indexing"
import { Session } from "../../src/session/session"
import { AppRuntime } from "../../src/effect/app-runtime"
import { InstanceRef } from "../../src/effect/instance-ref"
import { Instance } from "../../src/kilocode/instance"
import { Server } from "../../src/server/server"
import * as Log from "@opencode-ai/core/util/log"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

Log.init({ print: false })

const baseCfg: Partial<Config.Info> = {
  plugin: ["@kilocode/kilo-indexing"],
  indexing: {
    enabled: true,
    provider: "openai",
    model: "text-embedding-3-small",
    vectorStore: "qdrant",
    openai: { apiKey: "sk-test" },
  },
}

const configDir = process.env["KILO_CONFIG_DIR"]
const platform = process.env["KILO_PLATFORM"]

beforeEach(() => {
  process.env["KILO_PLATFORM"] = "cli"
})

afterEach(async () => {
  IndexingWorker.override()
  if (configDir === undefined) delete process.env["KILO_CONFIG_DIR"]
  else process.env["KILO_CONFIG_DIR"] = configDir
  if (platform === undefined) delete process.env["KILO_PLATFORM"]
  else process.env["KILO_PLATFORM"] = platform
  await disposeAllInstances()
})

describe("Design 2 pooled subfolder & per-tab scoped indexing", () => {
  test("shares unit workers across overlapping scopes, merges workspace-relative search results, and isolates model overrides", async () => {
    const created: Array<{ dir: string; key?: string; model?: string; ancestor?: string }> = []
    const searches: Array<{ dir: string; query: string; prefix?: string }> = []
    let rescans = 0

    IndexingWorker.override((directory, _root, _hooks, key) => {
      let model: string | undefined
      return {
        async init(input, _baseline, ancestorRoot) {
          model = input.modelId
          created.push({ dir: directory, key, model, ancestor: ancestorRoot })
          return {
            state: "Complete",
            message: "Indexed",
            processedFiles: 10,
            totalFiles: 10,
            percent: 100,
          }
        },
        async search(query, directoryPrefix) {
          searches.push({ dir: directory, query, prefix: directoryPrefix })
          const base = path.basename(directory)
          if (base === "projA") {
            return [
              {
                id: "a1",
                score: 0.92,
                payload: { filePath: "sub/a.ts", codeChunk: "export const a = 1", startLine: 1, endLine: 1 },
              },
            ]
          }
          if (base === "projB") {
            return [
              {
                id: "b1",
                score: 0.97,
                payload: { filePath: "b.ts", codeChunk: "export const b = 2", startLine: 1, endLine: 1 },
              },
            ]
          }
          return []
        },
        async rescan() {
          rescans += 1
          return {
            state: "Complete",
            message: "Rescanned",
            processedFiles: 10,
            totalFiles: 10,
            percent: 100,
          }
        },
        async dispose() {},
      }
    })

    await using tmp = await tmpdir({
      git: true,
      config: baseCfg,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "projA", "sub"), { recursive: true })
        await fs.mkdir(path.join(dir, "projB"), { recursive: true })
        await Bun.write(path.join(dir, "projA", "sub", "a.ts"), "export const a = 1\n")
        await Bun.write(path.join(dir, "projB", "b.ts"), "export const b = 2\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const instance = Instance.current
        const createSession = (override?: Record<string, unknown>, parentID?: string) =>
          AppRuntime.runPromise(
            Session.Service.use((svc) =>
              svc.create({
                ...(parentID ? { parentID: parentID as any } : {}),
                ...(override ? { metadata: { [SESSION_INDEXING_METADATA_KEY]: override } } : {}),
              }),
            ).pipe(Effect.provideService(InstanceRef, instance)),
          )

        const tab1 = await createSession({ includePaths: ["projA"] })
        const tab2 = await createSession({ includePaths: ["projA", "projB"] })
        const tab3 = await createSession({ includePaths: ["projA"], model: "text-embedding-3-large" })
        const childOfTab1 = await createSession(undefined, tab1.id)

        const waitComplete = async (sessionID: string) => {
          const deadline = performance.now() + 2_000
          while (performance.now() < deadline) {
            const st = await KiloIndexing.current(sessionID)
            if (st.state === "Complete") return st
            await new Promise((r) => setTimeout(r, 10))
          }
          throw new Error(`indexing did not reach Complete for ${sessionID}`)
        }

        // Tab 1 initializes projA unit
        const s1 = await waitComplete(tab1.id)
        expect(s1.state).toBe("Complete")
        expect(created).toHaveLength(1)
        expect(path.basename(created[0]!.dir)).toBe("projA")
        expect(created[0]!.ancestor).toBe(path.resolve(tmp.path))

        // Tab 2 reuses projA unit and creates only projB unit
        const s2 = await waitComplete(tab2.id)
        expect(s2.state).toBe("Complete")
        expect(s2.totalFiles).toBe(20)
        expect(created).toHaveLength(2)
        expect(created.map((c) => path.basename(c.dir))).toEqual(["projA", "projB"])

        // Tab 3 with a different model creates its own isolated projA unit
        const s3 = await waitComplete(tab3.id)
        expect(s3.state).toBe("Complete")
        expect(created).toHaveLength(3)
        expect(created[2]!.model).toBe("text-embedding-3-large")

        // Search on Tab 2 fans out across projA + projB, re-prefixes paths, and sorts descending by score
        const results = await KiloIndexing.search("hello", undefined, tab2.id)
        expect(results.map((r) => r.payload?.filePath)).toEqual(["projB/b.ts", "projA/sub/a.ts"])
        expect(results.map((r) => r.score)).toEqual([0.97, 0.92])

        // Directory-prefixed search on Tab 2 routes ONLY to projA with relative prefix "sub"
        searches.length = 0
        const scoped = await KiloIndexing.search("hello", "projA/sub", tab2.id)
        expect(scoped.map((r) => r.payload?.filePath)).toEqual(["projA/sub/a.ts"])
        expect(searches).toHaveLength(1)
        expect(path.basename(searches[0]!.dir)).toBe("projA")
        expect(searches[0]!.prefix).toBe("sub")

        // Subagent inherits Tab 1's projA scope via parentID walk
        searches.length = 0
        const subagentResults = await KiloIndexing.search("hello", undefined, childOfTab1.id)
        expect(subagentResults.map((r) => r.payload?.filePath)).toEqual(["projA/sub/a.ts"])
        expect(searches).toHaveLength(1)
        expect(path.basename(searches[0]!.dir)).toBe("projA")

        // HTTP GET /indexing/status?sessionID=... and POST /indexing/rescan?sessionID=...
        const app = Server.Default().app
        const headers = { "x-kilo-directory": tmp.path }
        const httpStatus = await app.request(`/indexing/status?sessionID=${encodeURIComponent(tab2.id)}`, { headers })
        expect(httpStatus.status).toBe(200)
        expect(await httpStatus.json()).toMatchObject({ state: "Complete", totalFiles: 20 })

        const httpRescan = await app.request(`/indexing/rescan?sessionID=${encodeURIComponent(tab2.id)}`, {
          method: "POST",
          headers,
        })
        expect(httpRescan.status).toBe(200)
        expect(rescans).toBe(2)
      },
    })
  })

  test("shares one serialized unit worker across whole-workspace default, explicit empty includePaths override, and differing watcherMode demands", async () => {
    const events: Array<{ op: "init" | "dispose"; dir: string; key?: string; watcherMode?: string }> = []
    let activeWorkersOnProjA = 0
    let maxConcurrentProjA = 0

    IndexingWorker.override((directory, _root, _hooks, key) => {
      let disposed = false
      const isProjA = path.basename(directory) === "projA"
      return {
        async init(input) {
          if (isProjA) {
            activeWorkersOnProjA += 1
            maxConcurrentProjA = Math.max(maxConcurrentProjA, activeWorkersOnProjA)
          }
          events.push({ op: "init", dir: path.basename(directory), key, watcherMode: input.watcherMode ?? "live" })
          return {
            state: "Complete",
            message: "Indexed",
            processedFiles: 2,
            totalFiles: 2,
            percent: 100,
          }
        },
        async search() {
          return []
        },
        async dispose() {
          if (disposed) return
          disposed = true
          if (isProjA) activeWorkersOnProjA -= 1
          events.push({ op: "dispose", dir: path.basename(directory), key })
        },
      }
    })

    await using tmp = await tmpdir({
      git: true,
      config: baseCfg,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "projA"), { recursive: true })
        await Bun.write(path.join(dir, "projA", "a.ts"), "export const a = 1\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const instance = Instance.current
        const createSession = (override?: Record<string, unknown>) =>
          AppRuntime.runPromise(
            Session.Service.use((svc) =>
              svc.create({
                ...(override ? { metadata: { [SESSION_INDEXING_METADATA_KEY]: override } } : {}),
              }),
            ).pipe(Effect.provideService(InstanceRef, instance)),
          )
        const updateSession = (sessionID: string, override: Record<string, unknown> | null) =>
          AppRuntime.runPromise(
            Session.Service.use((svc) =>
              svc.setMetadata({
                sessionID: sessionID as any,
                metadata: override ? { [SESSION_INDEXING_METADATA_KEY]: override } : {},
              }),
            ).pipe(Effect.provideService(InstanceRef, instance)),
          )

        const waitComplete = async (sessionID?: string) => {
          const deadline = performance.now() + 2_000
          while (performance.now() < deadline) {
            const st = await KiloIndexing.current(sessionID)
            if (st.state === "Complete") return st
            await new Promise((r) => setTimeout(r, 10))
          }
          throw new Error(`indexing did not reach Complete for ${sessionID ?? "default"}`)
        }

        // 1. Default whole-workspace unit AND a tab with explicit { includePaths: [] } share ONE worker
        const explicitWhole = await createSession({ includePaths: [] })
        await waitComplete(undefined)
        await waitComplete(explicitWhole.id)
        const rootInits = events.filter((e) => e.op === "init" && e.dir !== "projA")
        expect(rootInits).toHaveLength(1)

        // 2. Tab A (live) + Tab B (manual) on projA share ONE worker (live wins, zero concurrent workers)
        const tabLive = await createSession({ includePaths: ["projA"], watcherMode: "live" })
        const tabManual = await createSession({ includePaths: ["projA"], watcherMode: "manual" })
        await waitComplete(tabLive.id)
        await waitComplete(tabManual.id)
        expect(maxConcurrentProjA).toBe(1)
        expect(events.filter((e) => e.op === "init" && e.dir === "projA")).toHaveLength(1)

        // 3. Switching Tab A to manual transitions the single projA worker sequentially (dispose BEFORE re-init)
        await updateSession(tabLive.id, { includePaths: ["projA"], watcherMode: "manual" })
        await waitComplete(tabLive.id)
        expect(maxConcurrentProjA).toBe(1)
        const projAEvents = events.filter((e) => e.dir === "projA")
        expect(projAEvents.map((e) => `${e.op}:${e.watcherMode ?? ""}`)).toEqual([
          "init:live",
          "dispose:",
          "init:manual",
        ])
      },
    })
  })

  test("inherits provider.openrouter.options.provider.sort for OpenRouter embeddings unless specificProvider is set", async () => {
    const received: Array<{ provider: string; specific?: string; sort?: unknown }> = []
    IndexingWorker.override(() => ({
      async init(input) {
        received.push({
          provider: input.embedderProvider,
          specific: input.openRouterSpecificProvider,
          sort: input.openRouterProviderSort,
        })
        return { state: "Complete", message: "Indexed", processedFiles: 1, totalFiles: 1, percent: 100 }
      },
      async search() {
        return []
      },
      async dispose() {},
    }))

    await using tmpInherited = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        provider: {
          openrouter: {
            options: {
              provider: { sort: "price" },
            },
          },
        },
        indexing: {
          enabled: true,
          provider: "openrouter",
          model: "openai/text-embedding-3-small",
          vectorStore: "qdrant",
          openrouter: { apiKey: "sk-or-test" },
        },
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmpInherited.path
    await provideTestInstance({
      directory: tmpInherited.path,
      fn: async () => {
        const deadline = performance.now() + 2_000
        while (performance.now() < deadline) {
          if ((await KiloIndexing.current()).state === "Complete") break
          await new Promise((r) => setTimeout(r, 10))
        }
      },
    })

    await using tmpExplicit = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        provider: {
          openrouter: {
            options: {
              provider: { sort: "price" },
            },
          },
        },
        indexing: {
          enabled: true,
          provider: "openrouter",
          model: "openai/text-embedding-3-small",
          vectorStore: "qdrant",
          openrouter: { apiKey: "sk-or-test", specificProvider: "deepinfra" },
        },
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmpExplicit.path
    await provideTestInstance({
      directory: tmpExplicit.path,
      fn: async () => {
        const deadline = performance.now() + 2_000
        while (performance.now() < deadline) {
          if ((await KiloIndexing.current()).state === "Complete") break
          await new Promise((r) => setTimeout(r, 10))
        }
      },
    })

    await using tmpDefault = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        indexing: {
          enabled: true,
          provider: "openrouter",
          model: "openai/text-embedding-3-small",
          vectorStore: "qdrant",
          openrouter: { apiKey: "sk-or-test" },
        },
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmpDefault.path
    await provideTestInstance({
      directory: tmpDefault.path,
      fn: async () => {
        const deadline = performance.now() + 2_000
        while (performance.now() < deadline) {
          if ((await KiloIndexing.current()).state === "Complete") break
          await new Promise((r) => setTimeout(r, 10))
        }
      },
    })

    expect(received).toEqual([
      { provider: "openrouter", specific: undefined, sort: "price" },
      { provider: "openrouter", specific: "deepinfra", sort: undefined },
      { provider: "openrouter", specific: undefined, sort: "throughput" },
    ])
  })

  test("two tabs that together need more units than the old cap never shut down each other's indexers, even with different tuning", async () => {
    const events: Array<{ op: "init" | "dispose"; dir: string }> = []
    IndexingWorker.override((directory) => ({
      async init() {
        events.push({ op: "init", dir: path.basename(directory) })
        return { state: "Complete", message: "Indexed", processedFiles: 1, totalFiles: 1, percent: 100 }
      },
      async search() {
        return []
      },
      async dispose() {
        events.push({ op: "dispose", dir: path.basename(directory) })
      },
    }))

    const folders = Array.from({ length: 16 }, (_, index) => `proj${String(index).padStart(2, "0")}`)
    await using tmp = await tmpdir({
      git: true,
      config: baseCfg,
      init: async (dir) => {
        for (const folder of folders) {
          await fs.mkdir(path.join(dir, folder), { recursive: true })
          await Bun.write(path.join(dir, folder, "a.ts"), "export const a = 1\n")
        }
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const instance = Instance.current
        const createSession = (override: Record<string, unknown>) =>
          AppRuntime.runPromise(
            Session.Service.use((svc) =>
              svc.create({ metadata: { [SESSION_INDEXING_METADATA_KEY]: override } }),
            ).pipe(Effect.provideService(InstanceRef, instance)),
          )

        // 8 + 8 folders (> the old cap of 6), and the first folder is shared with different tuning.
        const tabA = await createSession({ includePaths: folders.slice(0, 8), searchMaxResults: 30 })
        const tabB = await createSession({ includePaths: [folders[0]!, ...folders.slice(8, 15)], searchMaxResults: 99 })

        const waitComplete = async (sessionID: string) => {
          const deadline = performance.now() + 5_000
          while (performance.now() < deadline) {
            const st = await KiloIndexing.current(sessionID)
            if (st.state === "Complete") return st
            await new Promise((r) => setTimeout(r, 10))
          }
          throw new Error(`indexing did not reach Complete for ${sessionID}`)
        }

        await waitComplete(tabA.id)
        await waitComplete(tabB.id)
        // Alternate status checks the way two open tabs do.
        for (let round = 0; round < 5; round += 1) {
          await KiloIndexing.current(tabA.id)
          await KiloIndexing.current(tabB.id)
        }

        expect(events.filter((e) => e.op === "dispose")).toEqual([])
        // 15 distinct folders, each booted exactly once; the shared one is not rebuilt for the other tab's tuning.
        expect(events.filter((e) => e.op === "init")).toHaveLength(15)
        expect(events.filter((e) => e.op === "init" && e.dir === folders[0])).toHaveLength(1)
      },
    })
  })

  test("folders excluded by the workspace root .kilocodeignore are not indexed and never widen to the whole workspace", async () => {
    const inits: string[] = []
    IndexingWorker.override((directory) => ({
      async init() {
        inits.push(path.basename(directory))
        return { state: "Complete", message: "Indexed", processedFiles: 1, totalFiles: 1, percent: 100 }
      },
      async search() {
        return []
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({
      git: true,
      config: baseCfg,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "keep"), { recursive: true })
        await fs.mkdir(path.join(dir, "skip-me"), { recursive: true })
        await Bun.write(path.join(dir, "keep", "a.ts"), "export const a = 1\n")
        await Bun.write(path.join(dir, "skip-me", "b.ts"), "export const b = 2\n")
        await Bun.write(path.join(dir, ".kilocodeignore"), "skip-me/\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const mixed = await KiloIndexing.current(undefined, { includePaths: ["keep", "skip-me"] } as never)
        expect(["Complete", "In Progress"]).toContain(mixed.state)
        const onlyIgnored = await KiloIndexing.current(undefined, { includePaths: ["skip-me"] } as never)
        expect(onlyIgnored.state).toBe("Disabled")
        expect(inits).toEqual(["keep"])
      },
    })
  })

  test("automatically retries transient EIO initialization failures and recovers to Complete", async () => {
    let attempts = 0
    IndexingWorker.override(() => ({
      async init() {
        attempts += 1
        if (attempts === 1) {
          throw new Error("EIO: i/o error, open '/workspace/projA/.gitignore'")
        }
        return { state: "Complete", message: "Indexed", processedFiles: 4, totalFiles: 4, percent: 100 }
      },
      async search() {
        return []
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({
      git: true,
      config: baseCfg,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "projA"), { recursive: true })
        await Bun.write(path.join(dir, "projA", "a.ts"), "export const a = 1\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const deadline = performance.now() + 4_000
        let finalStatus = await KiloIndexing.current(undefined, { includePaths: ["projA"] } as never)
        while (finalStatus.state !== "Complete" && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          finalStatus = await KiloIndexing.current(undefined, { includePaths: ["projA"] } as never)
        }
        expect(attempts).toBe(2)
        expect(finalStatus.state).toBe("Complete")
      },
    })
  })

  test("rescan reboots a unit whose initial boot failed instead of returning the stale error", async () => {
    let attempts = 0
    IndexingWorker.override(() => ({
      async init() {
        attempts += 1
        if (attempts === 1) {
          throw new Error("temporary embedder outage")
        }
        return { state: "Complete", message: "Indexed", processedFiles: 3, totalFiles: 3, percent: 100 }
      },
      async search() {
        return []
      },
      async rescan() {
        return { state: "Complete", message: "Rescanned", processedFiles: 3, totalFiles: 3, percent: 100 }
      },
      async dispose() {},
    }))

    await using tmp = await tmpdir({
      git: true,
      config: baseCfg,
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "projA"), { recursive: true })
        await Bun.write(path.join(dir, "projA", "a.ts"), "export const a = 1\n")
      },
    })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const deadline = performance.now() + 2_000
        let status = await KiloIndexing.current(undefined, { includePaths: ["projA"] } as never)
        while (status.state !== "Error" && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10))
          status = await KiloIndexing.current(undefined, { includePaths: ["projA"] } as never)
        }
        expect(status.state).toBe("Error")
        expect(attempts).toBe(1)

        const recovered = await KiloIndexing.rescan(undefined, { includePaths: ["projA"] } as never)
        expect(attempts).toBe(2)
        expect(recovered.state).toBe("Complete")
        const after = await KiloIndexing.current(undefined, { includePaths: ["projA"] } as never)
        expect(after.state).toBe("Complete")
      },
    })
  })
})
