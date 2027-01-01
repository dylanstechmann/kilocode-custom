import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import crypto from "node:crypto"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import {
  CacheManager,
  LanceDBVectorStore,
  computeCacheFilename,
  computeLanceDBName,
  readMaintenanceHistory,
  removeCollection,
  upsertCollection,
  type EmbeddingProfile,
} from "@kilocode/kilo-indexing/engine"
import { Global } from "@opencode-ai/core/global"
import { disposeInstance } from "../../src/effect/instance-registry"
import { KiloIndexing } from "../../src/kilocode/indexing"
import { IndexingWorker } from "../../src/kilocode/indexing-worker-client"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

const provider = "openai-compatible" as const
const modelId = "test-embed"
const dimension = 8
const profile: EmbeddingProfile = { provider, modelId, dimension }
const storageRoot = path.join(Global.Path.state, "indexing")

function must<T>(value: T | undefined | null, label = "value"): T {
  if (value == null) throw new Error(`Missing ${label}`)
  return value
}

function vec(seed: number): number[] {
  return Array.from({ length: dimension }, (_, i) => (i === seed % dimension ? 1 : 0))
}

function st(
  state: KiloIndexing.Status["state"],
  message: string,
  processedFiles = 0,
  totalFiles = 0,
  percent = totalFiles > 0 ? Math.round((processedFiles / totalFiles) * 100) : 0,
): KiloIndexing.Status {
  return { state, message, processedFiles, totalFiles, percent }
}

async function poll<T>(read: () => Promise<T | undefined>, message: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await read()
    if (found !== undefined) return found
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function dbId(unitDir: string): string {
  return `unit:${computeLanceDBName(unitDir, profile)}`
}

function dbPathOf(lancedbDir: string, unitDir: string): string {
  return path.join(lancedbDir, computeLanceDBName(unitDir, profile))
}

async function seedStore(
  lancedbDir: string,
  unitDir: string,
  rels: string[],
  opts?: { failedFiles?: number; message?: string; complete?: boolean },
): Promise<string> {
  const store = new LanceDBVectorStore(unitDir, dimension, lancedbDir, profile)
  await store.initialize()
  if (rels.length > 0) {
    await store.upsertPoints(
      rels.map((rel, i) => ({
        id: crypto.randomUUID(),
        vector: vec(i),
        payload: {
          filePath: rel,
          fileHash: `hash-${rel}`,
          codeChunk: `export const fixture = ${i}\n`,
          startLine: 1,
          endLine: 1,
        },
      })),
    )
  }
  if (opts?.failedFiles !== undefined) {
    await store.markIndexingPartial({ failedFiles: opts.failedFiles, message: opts.message ?? "embedder batch failed" })
  } else if (opts?.complete === false) {
    await store.markIndexingIncomplete()
  } else {
    await store.markIndexingComplete()
  }
  await store.close()
  return dbPathOf(lancedbDir, unitDir)
}

async function seedCache(root: string, unitDir: string, rels: string[]): Promise<string> {
  const cache = new CacheManager(root, unitDir, profile)
  await cache.initialize()
  for (const rel of rels) cache.updateHash(path.join(unitDir, rel), `hash-${rel}`)
  await cache.flush()
  return path.join(root, computeCacheFilename(unitDir, profile))
}

async function makeFixture(opts?: {
  folders?: string[]
  files?: string[]
  enabled?: boolean
  fileExtensions?: string[]
}) {
  const lanceTmp = await tmpdir({ git: false })
  const lancedbDir = path.join(lanceTmp.path, "lancedb")
  const files = opts?.files ?? []
  const tmp = await tmpdir({
    git: true,
    config: {
      plugin: ["@kilocode/kilo-indexing"],
      indexing: {
        enabled: opts?.enabled ?? true,
        provider,
        model: modelId,
        dimension,
        vectorStore: "lancedb",
        lancedb: { directory: lancedbDir },
        "openai-compatible": { baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key" },
        ...(opts?.fileExtensions ? { fileExtensions: opts.fileExtensions } : {}),
      },
    },
    init: async (dir) => {
      for (const folder of opts?.folders ?? []) {
        await fs.mkdir(path.join(dir, folder), { recursive: true })
      }
      for (const rel of files) {
        const full = path.join(dir, rel)
        await fs.mkdir(path.dirname(full), { recursive: true })
        await Bun.write(full, `export const fixture = ${JSON.stringify(rel)}\n`)
      }
    },
  })
  process.env["KILO_CONFIG_DIR"] = tmp.path
  return { tmp, lanceTmp, lancedbDir }
}

function fakeWorkers(opts?: {
  init?: (dir: string, hooks: IndexingWorker.Hooks) => KiloIndexing.Status | Promise<KiloIndexing.Status>
  rescan?: (dir: string) => KiloIndexing.Status | Promise<KiloIndexing.Status>
}) {
  const inits: string[] = []
  const rescans: string[] = []
  const disposes: string[] = []
  const keys = new Map<string, string>()
  IndexingWorker.override((dir, _root, hooks, key) => {
    const unit = path.resolve(dir)
    const timers = new Set<ReturnType<typeof setTimeout>>()
    if (key) keys.set(unit, key)
    return {
      async init() {
        inits.push(unit)
        if (opts?.init) return opts.init(unit, hooks)
        const handle = setTimeout(() => {
          timers.delete(handle)
          hooks.status(st("Complete", `Indexed ${path.basename(unit)}`, 2, 2, 100))
        }, 10)
        timers.add(handle)
        return st("In Progress", `Scanning ${path.basename(unit)}`, 0, 2, 0)
      },
      async search() {
        return []
      },
      async rescan() {
        rescans.push(unit)
        if (opts?.rescan) return opts.rescan(unit)
        return st("Complete", `Indexed ${path.basename(unit)}`, 2, 2, 100)
      },
      async dispose() {
        for (const handle of timers) clearTimeout(handle)
        timers.clear()
        disposes.push(unit)
      },
    }
  })
  return {
    inits,
    rescans,
    disposes,
    keys,
    disposeOf: (dir: string) => disposes.filter((d) => d === path.resolve(dir)).length,
    initsOf: (dir: string) => inits.filter((d) => d === path.resolve(dir)).length,
  }
}

async function waitJob(jobId: string, timeoutMs = 15_000): Promise<KiloIndexing.FleetJobSnapshot> {
  return poll(
    async () => {
      const job = KiloIndexing.listFleetJobs().find((j) => j.id === jobId)
      return job && job.state !== "running" ? job : undefined
    },
    `fleet job ${jobId} did not settle within ${timeoutMs}ms`,
    timeoutMs,
  )
}

async function startFourBlockers(dir: string, fake: { initsOf: (dir: string) => number }): Promise<string[]> {
  const ids: string[] = []
  for (let i = 1; i <= 4; i++) {
    const res = await KiloIndexing.fleetDatabaseAction({
      action: "index",
      includePaths: [`b${i}`],
      provider,
      model: `blocker-${i}`,
      dimension,
    })
    expect(res.ok).toBe(true)
    ids.push(must(res.job, `blocker ${i} job`).id)
  }
  // Each blocker job holds its fleet lease for as long as its item is active in scan phase (released only in scan finally).
  await poll(async () => {
    const jobs = KiloIndexing.listFleetJobs()
    const allLeasedActive = ids.every((id) => {
      const job = jobs.find((j) => j.id === id)
      return Boolean(job && job.state === "running" && job.activeFolderCount === 1 && job.active[0]?.phase === "scan")
    })
    const allBooted = [1, 2, 3, 4].every((i) => fake.initsOf(path.join(dir, `b${i}`)) === 1)
    return allLeasedActive && allBooted ? ids : undefined
  }, "4 blocker fleet jobs did not all hold active scan leases with initialized In Progress engines")
  return ids
}

async function cleanupArtifacts(opts?: { colIds?: string[]; files?: string[]; dirs?: string[] }) {
  KiloIndexing.cancelFleetJobs()
  IndexingWorker.override()
  KiloIndexing.setFleetTimingForTests()
  await disposeAllInstances()
  for (const id of opts?.colIds ?? []) {
    await removeCollection(storageRoot, id).catch(() => undefined)
  }
  for (const file of opts?.files ?? []) {
    await fs.rm(file, { force: true }).catch(() => undefined)
  }
  for (const dir of opts?.dirs ?? []) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

describe("Wave 2A KiloIndexing fleet bridge, actions, and discovery integration", () => {
  const saved = {
    platform: process.env["KILO_PLATFORM"],
    configDir: process.env["KILO_CONFIG_DIR"],
    disable: process.env["KILO_DISABLE_CODEBASE_INDEXING"],
  }

  beforeEach(() => {
    saved.platform = process.env["KILO_PLATFORM"]
    saved.configDir = process.env["KILO_CONFIG_DIR"]
    saved.disable = process.env["KILO_DISABLE_CODEBASE_INDEXING"]
    delete process.env["KILO_PLATFORM"]
    delete process.env["KILO_DISABLE_CODEBASE_INDEXING"]
  })

  afterEach(async () => {
    KiloIndexing.cancelFleetJobs()
    IndexingWorker.override()
    KiloIndexing.setFleetTimingForTests()
    await disposeAllInstances()
    if (saved.platform === undefined) delete process.env["KILO_PLATFORM"]
    else process.env["KILO_PLATFORM"] = saved.platform
    if (saved.configDir === undefined) delete process.env["KILO_CONFIG_DIR"]
    else process.env["KILO_CONFIG_DIR"] = saved.configDir
    if (saved.disable === undefined) delete process.env["KILO_DISABLE_CODEBASE_INDEXING"]
    else process.env["KILO_DISABLE_CODEBASE_INDEXING"] = saved.disable
  })

  test("root runDatabaseAction start and rescan fan out to folder units without booting root", async () => {
    const fx = await makeFixture({ folders: ["app", "lib"], files: ["app/a.ts", "lib/b.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    const rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])
    const rootId = dbId(dir)
    const fake = fakeWorkers()
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30 })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)

          const t0 = performance.now()
          const res = await KiloIndexing.runDatabaseAction({ id: rootId, action: "start" })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(res.ok).toBe(true)
          expect(res.message).toMatch(/Queued/i)
          expect(res.message).toMatch(/folder/i)
          const job0 = must(res.job, "start job")
          expect(job0.includeRootFallback).toBe(false)
          expect(res.fleet.some((j) => j.id === job0.id)).toBe(true)
          expect(res.databases.find((d) => d.id === rootId)?.workerLoaded).toBe(false)
          expect(res.databases.find((d) => d.id === rootId)?.chunkCount).toBe(1)
          expect(fake.inits).not.toContain(dir)

          const job = await waitJob(job0.id)
          expect(job.errors).toEqual([])
          expect(job.state).toBe("completed")
          expect(job.completedFolders).toBeGreaterThanOrEqual(2)
          expect(job.includeRootFallback).toBe(false)
          expect(fake.inits).toContain(appDir)
          expect(fake.inits).toContain(libDir)
          expect(fake.inits).not.toContain(dir)
          const afterStart = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === rootId),
            "root row after start",
          )
          expect(afterStart.workerLoaded).toBe(false)
          expect(afterStart.chunkCount).toBe(1)
          expect(existsSync(rootDbPath)).toBe(true)

          const mark = fake.inits.length
          const rmark = fake.rescans.length
          const t1 = performance.now()
          const res2 = await KiloIndexing.runDatabaseAction({ id: rootId, action: "rescan" })
          expect(performance.now() - t1).toBeLessThan(2000)
          expect(res2.ok).toBe(true)
          expect(res2.message).toMatch(/Queued/i)
          expect(res2.message).toMatch(/folder/i)
          const job1 = must(res2.job, "rescan job")
          expect(job1.includeRootFallback).toBe(false)

          const job2 = await waitJob(job1.id)
          expect(job2.errors).toEqual([])
          expect(job2.state).toBe("completed")
          expect(job2.completedFolders).toBeGreaterThanOrEqual(2)
          expect(job2.includeRootFallback).toBe(false)
          const touched = [...fake.inits.slice(mark), ...fake.rescans.slice(rmark)]
          expect(touched).toContain(appDir)
          expect(touched).toContain(libDir)
          expect(fake.inits).not.toContain(dir)
          expect(fake.rescans).not.toContain(dir)
          const afterRescan = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === rootId),
            "root row after rescan",
          )
          expect(afterRescan.workerLoaded).toBe(false)
          expect(afterRescan.chunkCount).toBe(1)
          expect(existsSync(rootDbPath)).toBe(true)
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("root clear and delete remove only root DB while leaving folder DBs intact", async () => {
    const fx = await makeFixture({ folders: ["app", "lib"], files: ["app/a.ts", "lib/b.ts", "root.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    let rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])
    const appDbPath = await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    const libDbPath = await seedStore(fx.lancedbDir, libDir, ["b.ts"])
    const rootId = dbId(dir)
    const appId = dbId(appDir)
    const libId = dbId(libDir)
    fakeWorkers()

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const listed = await KiloIndexing.listDatabases()
          expect(
            must(
              listed.databases.find((d) => d.id === rootId),
              "root row",
            ).dbPath,
          ).toBe(rootDbPath)
          expect(
            must(
              listed.databases.find((d) => d.id === appId),
              "app row",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              listed.databases.find((d) => d.id === libId),
              "lib row",
            ).chunkCount,
          ).toBe(1)

          const t0 = performance.now()
          const cleared = await KiloIndexing.runDatabaseAction({ id: rootId, action: "clear" })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(cleared.ok).toBe(true)
          expect(existsSync(rootDbPath)).toBe(false)
          expect(existsSync(appDbPath)).toBe(true)
          expect(existsSync(libDbPath)).toBe(true)
          expect(cleared.databases.find((d) => d.id === appId)?.chunkCount).toBe(1)
          expect(cleared.databases.find((d) => d.id === libId)?.chunkCount).toBe(1)

          rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])
          expect(existsSync(rootDbPath)).toBe(true)
          const t1 = performance.now()
          const deleted = await KiloIndexing.runDatabaseAction({ id: rootId, action: "delete" })
          expect(performance.now() - t1).toBeLessThan(2000)
          expect(deleted.ok).toBe(true)
          expect(existsSync(rootDbPath)).toBe(false)
          expect(existsSync(appDbPath)).toBe(true)
          expect(existsSync(libDbPath)).toBe(true)
          expect(
            must(
              deleted.databases.find((d) => d.id === appId),
              "app after delete",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              deleted.databases.find((d) => d.id === libId),
              "lib after delete",
            ).chunkCount,
          ).toBe(1)

          const fresh = await KiloIndexing.listDatabases()
          expect(fresh.databases.find((d) => d.id === appId)?.chunkCount).toBe(1)
          expect(fresh.databases.find((d) => d.id === libId)?.chunkCount).toBe(1)
          expect(fresh.databases.find((d) => d.id === rootId)).toBeUndefined()
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("root compact and prune queue folder-only maintenance and never write root sidecar entry", async () => {
    const fx = await makeFixture({ folders: ["app", "lib"], files: ["app/a.ts", "lib/b.ts", "root.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    const rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])
    const appDbPath = await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    const libDbPath = await seedStore(fx.lancedbDir, libDir, ["b.ts"])
    const caches = [await seedCache(storageRoot, appDir, ["a.ts"]), await seedCache(storageRoot, libDir, ["b.ts"])]
    const rootId = dbId(dir)

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const t0 = performance.now()
          const c = await KiloIndexing.runDatabaseAction({ id: rootId, action: "compact" })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(c.ok).toBe(true)
          expect(c.message).toMatch(/Queued/)
          expect(c.job).toBeDefined()
          const cj = must(c.job, "compact job")
          expect(cj.action).toBe("compact")
          expect(cj.includeRootFallback).toBe(false)
          expect(cj.totalFolders).toBe(2)

          await poll(async () => {
            const hist = await readMaintenanceHistory(storageRoot)
            const a = hist.entries[appDbPath]?.lastCompactedAt
            const b = hist.entries[libDbPath]?.lastCompactedAt
            return a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b) ? true : undefined
          }, "folder lastCompactedAt sidecar entries were not written")
          const cjDone = await waitJob(cj.id)
          expect(cjDone.state).toBe("completed")
          expect(cjDone.errors).toEqual([])
          expect((await readMaintenanceHistory(storageRoot)).entries[rootDbPath]).toBeUndefined()

          const rootAfterC = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === rootId),
            "root row after compact",
          )
          expect(rootAfterC.complete).toBe(true)
          expect(rootAfterC.chunkCount).toBe(1)
          expect(existsSync(rootDbPath)).toBe(true)

          const t1 = performance.now()
          const p = await KiloIndexing.runDatabaseAction({ id: rootId, action: "prune" })
          expect(performance.now() - t1).toBeLessThan(2000)
          expect(p.ok).toBe(true)
          expect(p.message).toMatch(/Queued/)
          expect(p.job).toBeDefined()
          const pj = must(p.job, "prune job")
          expect(pj.action).toBe("prune")
          expect(pj.includeRootFallback).toBe(false)

          await poll(async () => {
            const hist = await readMaintenanceHistory(storageRoot)
            const a = hist.entries[appDbPath]?.lastPrunedAt
            const b = hist.entries[libDbPath]?.lastPrunedAt
            return a !== undefined && b !== undefined && a > 0 && b > 0 ? true : undefined
          }, "folder lastPrunedAt sidecar entries were not written")
          const pjDone = await waitJob(pj.id)
          expect(pjDone.state).toBe("completed")
          expect(pjDone.errors).toEqual([])
          expect((await readMaintenanceHistory(storageRoot)).entries[rootDbPath]).toBeUndefined()

          const after = await KiloIndexing.listDatabases()
          expect(
            must(
              after.databases.find((d) => d.id === rootId),
              "root final",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              after.databases.find((d) => d.id === dbId(appDir)),
              "app final",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              after.databases.find((d) => d.id === dbId(libDir)),
              "lib final",
            ).chunkCount,
          ).toBe(1)
        },
      })
    } finally {
      await cleanupArtifacts({ files: caches })
    }
  }, 30_000)

  test("non-root unit start queues only that folder job and never starts sibling or root", async () => {
    const fx = await makeFixture({ folders: ["app", "other"], files: ["app/a.ts", "other/b.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const otherDir = path.join(dir, "other")
    await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    await seedStore(fx.lancedbDir, otherDir, ["b.ts"])
    const appId = dbId(appDir)
    const fake = fakeWorkers()
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30 })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const t0 = performance.now()
          const res = await KiloIndexing.runDatabaseAction({ id: appId, action: "start" })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(res.ok).toBe(true)
          expect(res.message).toContain("Queued")
          expect(res.message).toContain("app")
          const job = must(res.job, "non-root start job")
          expect(job.totalFolders).toBe(1)
          expect(job.includeRootFallback).toBe(false)

          const done = await waitJob(job.id)
          expect(done.state).toBe("completed")
          expect(done.completedFolders).toBe(1)
          expect(done.errors).toEqual([])
          expect(fake.inits).toEqual([appDir])
          expect(fake.inits).not.toContain(otherDir)
          expect(fake.inits).not.toContain(dir)
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("non-root unit compact and prune stay non-retiring and pass clean maintain input with AbortSignal", async () => {
    const fx = await makeFixture({ folders: ["app"], files: ["app/keep.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const appDbPath = await seedStore(fx.lancedbDir, appDir, ["keep.ts", "deleted.ts"])
    const cacheFile = await seedCache(storageRoot, appDir, ["keep.ts", "deleted.ts"])
    const appId = dbId(appDir)
    const fake = fakeWorkers({
      init: (unit) => st("Complete", `Indexed ${path.basename(unit)}`, 2, 2, 100),
    })

    const origMaintain = IndexingWorker.maintainVector
    const calls: Array<Parameters<typeof IndexingWorker.maintainVector>> = []
    const spy = spyOn(IndexingWorker, "maintainVector").mockImplementation(async (input, opts) => {
      calls.push(opts === undefined ? [input] : [input, opts])
      return origMaintain(input, opts)
    })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.current("sess-compact", {
            enabled: true,
            provider,
            model: modelId,
            dimension,
            includePaths: ["app"],
          })
          const booted = await poll(async () => {
            const row = (await KiloIndexing.listDatabases()).databases.find((d) => d.id === appId)
            return row && row.workerLoaded && row.status.state === "Complete" ? row : undefined
          }, "app unit did not become live Complete")
          expect(booted.running).toBe(true)
          expect(booted.chunkCount).toBe(2)

          const t0 = performance.now()
          const c = await KiloIndexing.runDatabaseAction({ id: appId, action: "compact" })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(c.ok).toBe(true)
          expect(c.message).toMatch(/Queued/)
          expect(c.job).toBeDefined()
          expect(c.databases.find((d) => d.id === appId)?.workerLoaded).toBe(true)
          expect(fake.disposeOf(appDir)).toBe(0)

          await poll(async () => {
            const hist = await readMaintenanceHistory(storageRoot)
            const ts = hist.entries[appDbPath]?.lastCompactedAt
            return ts !== undefined && Number.isFinite(ts) ? true : undefined
          }, "app lastCompactedAt was not recorded")
          const cj = await waitJob(must(c.job, "compact job").id)
          expect(cj.state).toBe("completed")
          expect(cj.errors).toEqual([])

          const afterCompact = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === appId),
            "app row after compact",
          )
          expect(afterCompact.workerLoaded).toBe(true)
          expect(afterCompact.running).toBe(true)
          expect(afterCompact.status.state).toBe("Complete")
          expect(afterCompact.status.state).not.toBe("Error")
          expect(afterCompact.complete).toBe(true)
          expect(afterCompact.chunkCount).toBe(2)
          expect(fake.disposeOf(appDir)).toBe(0)

          const t1 = performance.now()
          const p = await KiloIndexing.runDatabaseAction({ id: appId, action: "prune" })
          expect(performance.now() - t1).toBeLessThan(2000)
          expect(p.ok).toBe(true)
          expect(p.message).toMatch(/Queued/)
          expect(p.job).toBeDefined()
          expect(p.databases.find((d) => d.id === appId)?.workerLoaded).toBe(true)

          await poll(async () => {
            const listed = await KiloIndexing.listDatabases()
            const row = listed.databases.find((d) => d.id === appId)
            if (!row || row.chunkCount !== 1) return undefined
            const hist = await readMaintenanceHistory(storageRoot)
            const ts = hist.entries[appDbPath]?.lastPrunedAt
            return ts !== undefined && Number.isFinite(ts) ? row : undefined
          }, "prune did not remove stale deleted.ts chunk down to 1")
          const pj = await waitJob(must(p.job, "prune job").id)
          expect(pj.state).toBe("completed")
          expect(pj.errors).toEqual([])

          const afterPrune = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === appId),
            "app row after prune",
          )
          expect(afterPrune.chunkCount).toBe(1)
          expect(afterPrune.complete).toBe(true)
          expect(afterPrune.workerLoaded).toBe(true)
          expect(afterPrune.running).toBe(true)
          expect(afterPrune.status.state).toBe("Complete")
          expect(fake.disposeOf(appDir)).toBe(0)

          expect(calls.length).toBeGreaterThanOrEqual(2)
          for (const [input, opts] of calls) {
            expect("testDelayMs" in input).toBe(false)
            expect("retentionMs" in input).toBe(false)
            expect(opts?.signal).toBeInstanceOf(AbortSignal)
          }
        },
      })
    } finally {
      spy.mockRestore()
      await cleanupArtifacts({ files: [cacheFile] })
    }
  }, 30_000)

  test("clean bridge combines prune and compact with path formula equality and sidecar metrics", async () => {
    const fx = await makeFixture({ folders: ["app"], files: ["app/keep.ts", "root.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    await seedStore(fx.lancedbDir, appDir, ["keep.ts", "deleted.ts"])
    const rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])
    const cacheFile = await seedCache(storageRoot, appDir, ["keep.ts"])
    const appDbPath = dbPathOf(fx.lancedbDir, appDir)
    fakeWorkers()

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const listed = await KiloIndexing.listDatabases()
          const discoveredApp = must(
            listed.databases.find((d) => d.kind === "unit" && d.dbPath && path.resolve(d.workspacePath) === appDir),
            "discovered app row",
          )
          const appStorePath = must(discoveredApp.dbPath, "app dbPath")
          const appCachePath = must(discoveredApp.cachePath, "app cachePath")
          expect(path.join(fx.lancedbDir, computeLanceDBName(appDir, profile))).toBe(appStorePath)
          expect(appDbPath).toBe(appStorePath)
          expect(path.join(storageRoot, computeCacheFilename(appDir, profile))).toBe(appCachePath)
          expect(existsSync(appCachePath)).toBe(true)
          expect(discoveredApp.chunkCount).toBe(2)

          const t0 = performance.now()
          const res = await KiloIndexing.fleetDatabaseAction({ action: "clean", includePaths: ["app"] })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(res.ok).toBe(true)
          expect(res.message).toMatch(/Queued/)
          const job = must(res.job, "clean job")

          const entry = await poll(async () => {
            const hist = await readMaintenanceHistory(storageRoot)
            const e = hist.entries[appDbPath]
            if (!e) return undefined
            if (
              e.lastPrunedAt !== undefined &&
              Number.isFinite(e.lastPrunedAt) &&
              e.lastPrunedAt > 0 &&
              e.lastCompactedAt !== undefined &&
              Number.isFinite(e.lastCompactedAt) &&
              e.lastCompactedAt > 0
            ) {
              return e
            }
            return undefined
          }, "clean sidecar entry missing lastPrunedAt/lastCompactedAt")
          const done = await waitJob(job.id)
          expect(done.state).toBe("completed")
          expect(done.errors).toEqual([])
          const reclaimed = must(entry.lastReclaimedBytes, "entry lastReclaimedBytes")
          expect(Number.isFinite(reclaimed)).toBe(true)
          expect(reclaimed).toBeGreaterThanOrEqual(0)
          expect(done.removedFiles).toBe(1)
          expect(done.removedChunks).toBe(1)
          expect(Number.isFinite(done.reclaimedBytes)).toBe(true)
          expect(done.reclaimedBytes).toBeGreaterThanOrEqual(0)

          const histAfter = await readMaintenanceHistory(storageRoot)
          expect(histAfter.entries[rootDbPath]).toBeUndefined()
          expect(existsSync(rootDbPath)).toBe(true)
          const after = await KiloIndexing.listDatabases()
          expect(
            must(
              after.databases.find((d) => d.dbPath === appDbPath),
              "app after clean",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              after.databases.find((d) => d.dbPath === appDbPath),
              "app after clean",
            ).complete,
          ).toBe(true)
        },
      })
    } finally {
      await cleanupArtifacts({ files: [cacheFile] })
    }
  }, 30_000)

  test("clean with missing explicit includePaths returns ok false with zero side effects", async () => {
    const fx = await makeFixture({ folders: ["app"], files: ["app/a.ts", "root.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const appDbPath = await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    const rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const beforeHist = await readMaintenanceHistory(storageRoot)
          const beforeKeys = Object.keys(beforeHist.entries).sort()
          const beforeDisk = (await KiloIndexing.listDatabases()).databases.map((d) => `${d.id}:${d.chunkCount}`).sort()

          const res = await KiloIndexing.fleetDatabaseAction({ action: "clean", includePaths: ["does-not-exist"] })
          expect(res.ok).toBe(false)
          expect(res.message).toMatch(/No matching folder databases to clean/i)
          expect(res.job).toBeUndefined()
          expect(res.activeMaintenanceCount).toBe(0)
          expect(res.fleet.filter((j) => j.state === "running")).toEqual([])
          expect(res.maintenance.items).toEqual([])

          const afterHist = await readMaintenanceHistory(storageRoot)
          expect(Object.keys(afterHist.entries).sort()).toEqual(beforeKeys)
          expect(existsSync(appDbPath)).toBe(true)
          expect(existsSync(rootDbPath)).toBe(true)
          const afterDisk = (await KiloIndexing.listDatabases()).databases.map((d) => `${d.id}:${d.chunkCount}`).sort()
          expect(afterDisk).toEqual(beforeDisk)
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("virtual collection with sourceIds and empty includePaths fans out start and compact only to members", async () => {
    const fx = await makeFixture({
      folders: ["app", "lib"],
      files: ["app/a.ts", "lib/b.ts", "root.ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    const appDbPath = await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    const libDbPath = await seedStore(fx.lancedbDir, libDir, ["b.ts"])
    const rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts"])
    const now = Date.now()
    const colId = "col-virt1"
    await upsertCollection(storageRoot, {
      id: colId,
      name: "AB",
      workspacePath: dir,
      kind: "virtual",
      includePaths: [],
      sourceIds: [dbId(appDir), dbId(libDir)],
      provider,
      modelId,
      dimension,
      createdAt: now,
      updatedAt: now,
    })
    const fake = fakeWorkers()
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30 })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const listed = await KiloIndexing.listDatabases()
          const virt = must(
            listed.databases.find((d) => d.kind === "virtual" && d.id === colId),
            "virtual collection row",
          )
          expect(virt.inWorkspace).toBe(true)
          expect(virt.chunkCount).toBe(2)

          const s = await KiloIndexing.runDatabaseAction({ id: colId, action: "start" })
          expect(s.ok).toBe(true)
          expect(s.message).toMatch(/Queued/)
          const sj0 = must(s.job, "virtual start job")
          expect(sj0.totalFolders).toBe(2)
          expect(sj0.includeRootFallback).toBe(false)
          const sj = await waitJob(sj0.id)
          expect(sj.state).toBe("completed")
          expect(sj.completedFolders).toBe(2)
          expect(sj.errors).toEqual([])
          expect([...new Set(fake.inits)].sort()).toEqual([appDir, libDir].sort())
          expect(fake.inits).not.toContain(dir)

          const afterStartRoot = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === dbId(dir)),
            "root row after virtual start",
          )
          expect(afterStartRoot.workerLoaded).toBe(false)
          expect(afterStartRoot.chunkCount).toBe(1)
          expect(existsSync(rootDbPath)).toBe(true)

          const c = await KiloIndexing.runDatabaseAction({ id: colId, action: "compact" })
          expect(c.ok).toBe(true)
          expect(c.message).toMatch(/Queued/)
          const cj0 = must(c.job, "virtual compact job")
          expect(cj0.includeRootFallback).toBe(false)
          await poll(async () => {
            const hist = await readMaintenanceHistory(storageRoot)
            const a = hist.entries[appDbPath]?.lastCompactedAt
            const b = hist.entries[libDbPath]?.lastCompactedAt
            return a !== undefined && b !== undefined ? true : undefined
          }, "virtual compact did not record member sidecar entries")
          const cj = await waitJob(cj0.id)
          expect(cj.state).toBe("completed")
          expect(cj.errors).toEqual([])
          expect((await readMaintenanceHistory(storageRoot)).entries[rootDbPath]).toBeUndefined()

          const after = await KiloIndexing.listDatabases()
          expect(
            must(
              after.databases.find((d) => d.id === dbId(dir)),
              "root after virtual compact",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              after.databases.find((d) => d.id === dbId(appDir)),
              "app after virtual compact",
            ).chunkCount,
          ).toBe(1)
          expect(
            must(
              after.databases.find((d) => d.id === dbId(libDir)),
              "lib after virtual compact",
            ).chunkCount,
          ).toBe(1)
        },
      })
    } finally {
      await cleanupArtifacts({ colIds: [colId] })
    }
  }, 30_000)

  test("virtual status ignores live root In Progress and virtual compact never disposes root unit", async () => {
    const fx = await makeFixture({
      folders: ["app", "lib"],
      files: ["app/a.ts", "lib/b.ts", "root.ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    const appDbPath = await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    const libDbPath = await seedStore(fx.lancedbDir, libDir, ["b.ts"])
    const rootDbPath = await seedStore(fx.lancedbDir, dir, ["root.ts", "root2.ts"])
    const now = Date.now()
    const colId = "col-virt1"
    await upsertCollection(storageRoot, {
      id: colId,
      name: "AB",
      workspacePath: dir,
      kind: "virtual",
      includePaths: [],
      sourceIds: [dbId(appDir), dbId(libDir)],
      provider,
      modelId,
      dimension,
      createdAt: now,
      updatedAt: now,
    })
    const fake = fakeWorkers({
      init: (unit) =>
        unit === dir
          ? st("In Progress", "Indexing 123 of 999 files", 123, 999, 12)
          : st("Complete", "Indexed folder", 1, 1, 100),
      rescan: (unit) =>
        unit === dir
          ? st("In Progress", "Indexing 123 of 999 files", 123, 999, 12)
          : st("Complete", "Indexed folder", 1, 1, 100),
    })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.current("sess-root-live", {
            enabled: true,
            provider,
            model: modelId,
            dimension,
            includePaths: [],
          })
          const snapshot = await poll(async () => {
            const listed = await KiloIndexing.listDatabases()
            const rootRow = listed.databases.find((d) => d.kind === "unit" && d.workspacePath === dir)
            const virtRow = listed.databases.find((d) => d.kind === "virtual" && d.id === colId)
            if (rootRow && virtRow && rootRow.workerLoaded && rootRow.status.state === "In Progress") {
              return { rootRow, virtRow }
            }
            return undefined
          }, "root live unit did not report In Progress")

          expect(snapshot.rootRow.status.totalFiles).toBe(999)
          expect(snapshot.rootRow.status.processedFiles).toBe(123)
          expect(snapshot.virtRow.status.state).not.toBe("In Progress")
          expect(snapshot.virtRow.status.state).toBe("Complete")
          expect(snapshot.virtRow.status.message).not.toContain("999")
          expect(snapshot.virtRow.status.message).not.toContain("123")
          expect(snapshot.virtRow.status.message).not.toContain("Indexing 123")
          expect(snapshot.virtRow.status.totalFiles).not.toBe(999)
          expect(snapshot.virtRow.workerLoaded).toBe(false)
          expect(snapshot.virtRow.running).toBe(false)

          const vc = await KiloIndexing.runDatabaseAction({ id: colId, action: "compact" })
          expect(vc.ok).toBe(true)
          expect(vc.message).toMatch(/Queued/)
          await poll(async () => {
            const hist = await readMaintenanceHistory(storageRoot)
            const a = hist.entries[appDbPath]?.lastCompactedAt
            const b = hist.entries[libDbPath]?.lastCompactedAt
            return a !== undefined && b !== undefined ? true : undefined
          }, "member sidecar entries missing after virtual compact")
          const done = await waitJob(must(vc.job, "virtual compact job").id)
          expect(done.state).toBe("completed")
          expect(done.errors).toEqual([])
          expect((await readMaintenanceHistory(storageRoot)).entries[rootDbPath]).toBeUndefined()

          const after = await KiloIndexing.listDatabases()
          const rootAfter = must(
            after.databases.find((d) => d.kind === "unit" && d.workspacePath === dir),
            "root row after virtual compact",
          )
          expect(fake.disposeOf(dir)).toBe(0)
          expect(rootAfter.workerLoaded).toBe(true)
          expect(rootAfter.status.state).toBe("In Progress")
          expect(rootAfter.status.totalFiles).toBe(999)
          expect(rootAfter.chunkCount).toBe(2)
          expect(fake.inits).toEqual([dir])
        },
      })
    } finally {
      await cleanupArtifacts({ colIds: [colId] })
    }
  }, 30_000)

  test("listDatabases reports exact disk totals, workerLoaded, partial metadata, and Complete 0-chunk status", async () => {
    const fx = await makeFixture({
      folders: ["app", "lib", "partial", "empty"],
      files: ["app/a.ts", "lib/b.ts", "partial/p1.ts", "partial/p2.ts", "empty/e.ts", "root.ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    const partialDir = path.join(dir, "partial")
    const emptyDir = path.join(dir, "empty")
    await seedStore(fx.lancedbDir, dir, ["root.ts"])
    await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    await seedStore(fx.lancedbDir, libDir, ["b.ts"])
    await seedStore(fx.lancedbDir, partialDir, ["p1.ts", "p2.ts"], {
      failedFiles: 2,
      message: "embedder batch failed",
    })
    await seedStore(fx.lancedbDir, emptyDir, [])

    let snapId: string | undefined
    let snapDir: string | undefined
    let snapCache: string | undefined
    fakeWorkers()

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const merged = await KiloIndexing.mergeDatabases({
            name: "Snap",
            sourceIds: [dbId(appDir), dbId(libDir)],
            mode: "physical",
          })
          snapId = merged.collection.id
          snapDir = must(
            merged.databases.find((d) => d.id === snapId),
            "snapshot row",
          ).dbPath
          snapCache = path.join(storageRoot, `merged-cache-${snapId}.json`)

          const listed = await KiloIndexing.listDatabases()
          expect(typeof listed.totalDiskBytes).toBe("number")
          expect(listed.workspaceDiskBytes + listed.snapshotDiskBytes + listed.externalDiskBytes).toBe(
            listed.totalDiskBytes,
          )
          expect(listed.workspaceDiskBytes).toBeGreaterThanOrEqual(0)
          expect(listed.workspaceDiskBytes).toBeGreaterThan(0)
          expect(listed.snapshotDiskBytes).toBeGreaterThan(0)
          expect(Number.isFinite(listed.reclaimableBytes)).toBe(true)
          for (const row of listed.databases) {
            expect(typeof row.workerLoaded).toBe("boolean")
            expect(row.running).toBe(row.workerLoaded)
          }
          expect(Array.isArray(listed.fleet)).toBe(true)
          expect(typeof listed.activeMaintenanceCount).toBe("number")
          expect(typeof listed.maintenance.queued).toBe("number")
          expect(typeof listed.maintenance.running).toBe("number")
          expect(Array.isArray(listed.maintenance.items)).toBe(true)

          const snap = must(
            listed.databases.find((d) => d.id === snapId),
            "physical snapshot row",
          )
          expect(snap.kind).toBe("physical")
          expect(snap.workerLoaded).toBe(false)
          expect(snap.running).toBe(false)
          expect(snap.diskBytes).toBeGreaterThan(0)
          expect(snap.status.state).toBe("Complete")

          const partial = must(
            listed.databases.find((d) => d.kind === "unit" && path.resolve(d.workspacePath) === partialDir),
            "partial row",
          )
          expect(partial.complete).toBe(false)
          expect(partial.incompleteFiles).toBe(2)
          expect(partial.chunkCount).toBeGreaterThanOrEqual(2)
          expect(partial.status.state).toBe("Standby")
          expect(partial.status.message).toContain("2 failed to embed")
          expect(typeof partial.partialReason).toBe("string")
          expect(must(partial.partialReason).length).toBeGreaterThan(0)
          expect(partial.workerLoaded).toBe(false)

          const empty = must(
            listed.databases.find((d) => d.kind === "unit" && path.resolve(d.workspacePath) === emptyDir),
            "empty row",
          )
          expect(empty.complete).toBe(true)
          expect(empty.chunkCount).toBe(0)
          expect(empty.status.state).toBe("Complete")
          expect(empty.status.percent).toBe(100)
          expect(empty.status.message).not.toMatch(/Partial/i)
          expect(empty.partialReason).toBeUndefined()
        },
      })
    } finally {
      await cleanupArtifacts({
        colIds: snapId ? [snapId] : [],
        ...(snapCache ? { files: [snapCache] } : {}),
        ...(snapDir ? { dirs: [snapDir] } : {}),
      })
    }
  }, 30_000)

  test("partial row pause while loaded records Paused by user partialReason", async () => {
    const fx = await makeFixture({ folders: ["partial"], files: ["partial/p1.ts", "partial/p2.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const partialDir = path.join(dir, "partial")
    await seedStore(fx.lancedbDir, partialDir, ["p1.ts", "p2.ts"], {
      failedFiles: 2,
      message: "embedder batch failed",
    })
    const partialId = dbId(partialDir)
    fakeWorkers({
      init: () => st("Standby", "Partial index ready (2 chunks, resumable)", 2, 4, 50),
      rescan: () => st("Standby", "Partial index ready (2 chunks, resumable)", 2, 4, 50),
    })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.current(undefined, {
            enabled: true,
            provider,
            model: modelId,
            dimension,
            includePaths: ["partial"],
          })
          const livePartial = await poll(async () => {
            const row = (await KiloIndexing.listDatabases()).databases.find((d) => d.id === partialId)
            return row && row.workerLoaded && row.status.state === "Standby" ? row : undefined
          }, "partial unit did not load as Standby")
          expect(livePartial.running).toBe(true)
          expect(livePartial.complete).toBe(false)

          const paused = await KiloIndexing.runDatabaseAction({ id: partialId, action: "pause" })
          expect(paused.ok).toBe(true)
          expect(paused.message).toMatch(/Paused|already paused/)
          const row = must(
            paused.databases.find((d) => d.id === partialId),
            "paused partial row",
          )
          expect(typeof row.partialReason).toBe("string")
          expect(row.partialReason).toContain("Paused by user")

          const fresh = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === partialId),
            "fresh paused partial row",
          )
          expect(fresh.partialReason).toContain("Paused by user")
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("whole-workspace KiloIndexing rescan returns quickly and runs root fallback after folder scans", async () => {
    const fx = await makeFixture({
      folders: ["app", "lib"],
      files: ["app/a.ts", "lib/b.ts"],
      enabled: true,
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const libDir = path.join(dir, "lib")
    await seedStore(fx.lancedbDir, dir, ["root.ts"])
    const fake = fakeWorkers()
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30 })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          const t0 = performance.now()
          const status = await KiloIndexing.rescan(undefined, { enabled: true, includePaths: [] })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(status.state).toBe("In Progress")
          expect(fake.inits).not.toContain(dir)

          const job = await poll(async () => {
            const found = KiloIndexing.listFleetJobs().find(
              (j) => j.includeRootFallback && j.trigger === "manual" && j.action === "index",
            )
            return found && found.state !== "running" ? found : undefined
          }, "whole-workspace fleet rescan job did not complete")
          expect(job.errors).toEqual([])
          expect(job.state).toBe("completed")
          expect(job.includeRootFallback).toBe(true)
          expect(job.rootFallbackState).toBe("completed")
          expect(job.totalFolders).toBe(2)
          expect(job.completedFolders).toBe(2)

          const initOrder = fake.inits
          expect(initOrder).toContain(appDir)
          expect(initOrder).toContain(libDir)
          expect(initOrder.at(-1)).toBe(dir)
          expect(initOrder.indexOf(appDir)).toBeLessThan(initOrder.indexOf(dir))
          expect(initOrder.indexOf(libDir)).toBeLessThan(initOrder.indexOf(dir))
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("subset KiloIndexing rescan keeps immediate result and auto-indexes remaining folders without root", async () => {
    const fx = await makeFixture({
      folders: ["app", "other"],
      files: ["app/a.ts", "other/b.ts"],
      enabled: true,
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const otherDir = path.join(dir, "other")
    await seedStore(fx.lancedbDir, dir, ["app/a.ts", "other/b.ts"])
    const rootId = dbId(dir)
    const fake = fakeWorkers()
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30 })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          const stRes = await KiloIndexing.rescan(undefined, { enabled: true, includePaths: ["app"] })
          expect(stRes.state).toBe("Complete")
          expect(fake.inits).toContain(appDir)
          expect(fake.inits).not.toContain(otherDir)
          expect(fake.inits).not.toContain(dir)

          const autoJob = await poll(async () => {
            const found = KiloIndexing.listFleetJobs().find(
              (j) => j.trigger === "auto" && j.action === "index" && j.state !== "running",
            )
            return found
          }, "background auto index job did not finish")
          expect(autoJob.includeRootFallback).toBe(false)
          expect(autoJob.state).toBe("completed")
          expect(autoJob.errors).toEqual([])
          await poll(async () => {
            const jobs = KiloIndexing.listFleetJobs()
            return jobs.every((j) => j.state !== "running") ? true : undefined
          }, "fleet jobs did not all settle")

          expect(fake.inits).toContain(otherDir)
          expect(fake.inits).not.toContain(dir)
          const jobs = KiloIndexing.listFleetJobs()
          expect(jobs.some((j) => j.includeRootFallback)).toBe(false)
          const rootRow = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.id === rootId),
            "root row after subset rescan",
          )
          expect(rootRow.workerLoaded).toBe(false)
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("fleet cancel requests cancelUnit for session-referenced unit while keeping it loaded and undisposed", async () => {
    const fx = await makeFixture({ folders: ["app", "other"], files: ["app/a.ts", "other/b.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const otherDir = path.join(dir, "other")
    await seedStore(fx.lancedbDir, appDir, ["a.ts"])
    const fake = fakeWorkers({
      init: (unit) => st("In Progress", `Scanning ${path.basename(unit)}`, 0, 10, 0),
      rescan: (unit) => st("In Progress", `Scanning ${path.basename(unit)}`, 0, 10, 0),
    })

    const origCancel = IndexingWorker.cancelUnit
    const cancelKeys: string[] = []
    const cancelSpy = spyOn(IndexingWorker, "cancelUnit").mockImplementation(async (key, opts) => {
      cancelKeys.push(key)
      return origCancel(key, opts)
    })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.current("sess-protect", {
            enabled: true,
            provider,
            model: modelId,
            dimension,
            includePaths: ["app"],
          })
          await poll(async () => {
            const row = (await KiloIndexing.listDatabases()).databases.find(
              (d) => d.kind === "unit" && path.resolve(d.workspacePath) === appDir,
            )
            return row && row.workerLoaded && row.status.state === "In Progress" && fake.initsOf(appDir) === 1
              ? true
              : undefined
          }, "session app unit did not become live In Progress")

          const appKey = must(fake.keys.get(appDir), "app unit key")
          const started = await KiloIndexing.fleetDatabaseAction({ action: "index", includePaths: ["app"] })
          expect(started.ok).toBe(true)
          const jobId = must(started.job, "fleet start job").id

          await poll(async () => {
            const job = KiloIndexing.listFleetJobs().find((j) => j.id === jobId)
            return job && job.state === "running" && job.active.some((a) => a.relPath === "app" && a.phase === "scan")
              ? true
              : undefined
          }, "app fleet item did not become active in scan phase")
          expect(fake.initsOf(appDir)).toBe(1)

          const cancelled = KiloIndexing.cancelFleetJobs(jobId)
          expect(cancelled.ok).toBe(true)
          expect(KiloIndexing.listFleetJobs().find((j) => j.id === jobId)?.state).toBe("cancelled")

          await poll(
            async () => (cancelKeys.includes(appKey) ? true : undefined),
            "referenced unit cancelUnit request never fired",
          )

          expect(cancelKeys).toContain(appKey)
          expect(fake.disposeOf(appDir)).toBe(0)
          const protectedRow = must(
            (await KiloIndexing.listDatabases()).databases.find((d) => d.kind === "unit" && d.workspacePath === appDir),
            "protected app row after cancel",
          )
          expect(protectedRow.workerLoaded).toBe(true)
          expect(protectedRow.status.state).toBe("In Progress")

          // Positive control: a non-session-referenced running fleet unit IS cancelled via cancelUnit.
          const otherStart = await KiloIndexing.fleetDatabaseAction({ action: "index", includePaths: ["other"] })
          expect(otherStart.ok).toBe(true)
          await poll(async () => {
            const job = KiloIndexing.listFleetJobs().find((j) => j.id === must(otherStart.job).id)
            return job &&
              job.active.some((a) => a.relPath === "other" && a.phase === "scan") &&
              fake.initsOf(otherDir) >= 1
              ? true
              : undefined
          }, "other fleet item did not become active in scan phase")
          const otherKey = must(fake.keys.get(otherDir), "other unit key")
          KiloIndexing.cancelFleetJobs()
          await poll(
            async () => (cancelKeys.includes(otherKey) ? true : undefined),
            "non-protected unit cancelUnit control call never fired",
          )
          expect(cancelKeys).toContain(appKey)
          expect(fake.disposeOf(appDir)).toBe(0)
        },
      })
    } finally {
      cancelSpy.mockRestore()
      await cleanupArtifacts()
    }
  }, 30_000)

  test("boot auto-slice passes excludeKey self-guard so pkg DB slices from complete root DB", async () => {
    const fx = await makeFixture({
      files: ["pkg/a.ts", "pkg/b.ts", "other/other.ts"],
      fileExtensions: [".ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const pkgDir = path.join(dir, "pkg")
    await seedStore(fx.lancedbDir, dir, ["pkg/a.ts", "pkg/b.ts", "other/other.ts"])
    const pkgDbPath = dbPathOf(fx.lancedbDir, pkgDir)
    expect(existsSync(path.join(pkgDbPath, "vector.lance"))).toBe(false)
    const pkgCachePath = path.join(storageRoot, computeCacheFilename(pkgDir, profile))
    const fake = fakeWorkers({
      init: () => st("Complete", "Indexed pkg", 2, 2, 100),
    })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.current("sess-pkg-slice", {
            enabled: true,
            provider,
            model: modelId,
            dimension,
            includePaths: ["pkg"],
          })
          const pkgRow = await poll(async () => {
            const listed = await KiloIndexing.listDatabases()
            return listed.databases.find(
              (d) =>
                d.kind === "unit" &&
                !d.isWholeWorkspace &&
                d.includePaths.includes("pkg") &&
                d.chunkCount > 0 &&
                Boolean(d.dbPath && existsSync(d.dbPath)),
            )
          }, "pkg unit DB was not auto-sliced from complete root DB")
          expect(pkgRow.dbPath).toBe(pkgDbPath)
          expect(pkgRow.includePaths).toContain("pkg")
          expect(pkgRow.chunkCount).toBe(2)
          expect(pkgRow.complete).toBe(true)
          expect(existsSync(path.join(pkgDbPath, "vector.lance"))).toBe(true)
          expect(existsSync(pkgCachePath)).toBe(true)
          expect(fake.inits).toContain(pkgDir)
        },
      })
    } finally {
      await cleanupArtifacts({ files: [pkgCachePath] })
    }
  }, 30_000)

  test("slot-wait TOCTOU reuses live session Cache created during wait and retires it on disposeAllInstances", async () => {
    const fx = await makeFixture({
      folders: ["b1", "b2", "b3", "b4", "f5"],
      files: ["b1/a.ts", "b2/a.ts", "b3/a.ts", "b4/a.ts", "f5/a.ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const bDirs = ["b1", "b2", "b3", "b4"].map((rel) => path.join(dir, rel))
    const f5Dir = path.join(dir, "f5")
    await seedStore(fx.lancedbDir, f5Dir, ["a.ts"])
    const hooksMap = new Map<string, IndexingWorker.Hooks>()
    const fake = fakeWorkers({
      init: (unit, hooks) => {
        hooksMap.set(unit, hooks)
        if (unit === f5Dir) return st("Complete", "Indexed f5", 1, 1, 100)
        return st("In Progress", `Scanning ${path.basename(unit)}`, 0, 10, 0)
      },
      rescan: (unit) => st("Complete", `Indexed ${path.basename(unit)}`, 1, 1, 100),
    })
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30, slotWaitMs: 15_000 })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          await startFourBlockers(dir, fake)

          const started = await KiloIndexing.fleetDatabaseAction({
            action: "index",
            includePaths: ["f5"],
            provider,
            model: modelId,
            dimension,
          })
          expect(started.ok).toBe(true)
          const job5Id = must(started.job, "5th fleet job").id

          await poll(async () => {
            const job = KiloIndexing.listFleetJobs().find((j) => j.id === job5Id)
            return job && job.state === "running" && job.active.some((a) => a.relPath === "f5" && a.phase === "scan")
              ? true
              : undefined
          }, "5th job item did not enter scan phase")
          // Two 50ms slot-wait ticks pass with cap saturated and no f5 Cache -> bridge is inside slot wait.
          await new Promise((resolve) => setTimeout(resolve, 120))
          expect(fake.inits.length).toBe(4)
          expect(fake.initsOf(f5Dir)).toBe(0)

          const sessionOverride = {
            enabled: true,
            provider,
            model: modelId,
            dimension,
            includePaths: ["f5"],
            watcherMode: "manual" as const,
          }
          await KiloIndexing.current("sess-f5", sessionOverride)
          await poll(async () => {
            const cur = await KiloIndexing.current("sess-f5", sessionOverride)
            return cur.state === "Complete" ? true : undefined
          }, "session f5 unit did not reach Complete")
          expect(fake.initsOf(f5Dir)).toBe(1)
          const sessionKey = must(fake.keys.get(f5Dir), "session unit key")

          // Bridge finds session unit during wait, never overwrites it, and still respects cap while 4 hold leases.
          await new Promise((resolve) => setTimeout(resolve, 120))
          expect(fake.initsOf(f5Dir)).toBe(1)
          expect(fake.inits.length).toBe(5)
          expect(fake.disposeOf(f5Dir)).toBe(0)

          // Release ONE blocker lease by finishing blocker 1 -> bridge proceeds by reusing session Cache.
          must(hooksMap.get(must(bDirs[0], "b1 dir")), "b1 hooks").status(
            st("Complete", "Blocker 1 complete", 1, 1, 100),
          )
          const done5 = await waitJob(job5Id)
          expect(done5.state).toBe("completed")
          expect(done5.errors).toEqual([])
          expect(fake.initsOf(f5Dir)).toBe(1)
          expect(fake.inits.length).toBe(5)
          expect(fake.keys.get(f5Dir)).toBe(sessionKey)
          expect(fake.disposeOf(f5Dir)).toBe(0)

          const row = must(
            (await KiloIndexing.listDatabases()).databases.find(
              (d) => d.kind === "unit" && path.resolve(d.workspacePath) === f5Dir,
            ),
            "f5 row after bridge scan",
          )
          expect(row.workerLoaded).toBe(true)
          expect(row.status.state).toBe("Complete")

          await disposeAllInstances()
          expect(fake.disposeOf(f5Dir)).toBe(1)
          expect(fake.initsOf(f5Dir)).toBe(1)
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("MAX_FLEET_ACTIVE_UNITS cap never starts 5th leased unit past slotWaitMs and retry runs after blockers cancel", async () => {
    const fx = await makeFixture({
      folders: ["b1", "b2", "b3", "b4", "f5"],
      files: ["b1/a.ts", "b2/a.ts", "b3/a.ts", "b4/a.ts", "f5/a.ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const f5Dir = path.join(dir, "f5")
    const f5Model = "target-5"
    const fake = fakeWorkers({
      init: (unit) =>
        unit === f5Dir
          ? st("Complete", "Indexed f5", 1, 1, 100)
          : st("In Progress", `Scanning ${path.basename(unit)}`, 0, 10, 0),
      rescan: () => st("Complete", "Indexed target", 1, 1, 100),
    })
    const cancelSpy = spyOn(IndexingWorker, "cancelUnit").mockImplementation(async () => {})
    const slotWaitMs = 300
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30, slotWaitMs })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          const blockerIds = await startFourBlockers(dir, fake)
          const activeLeasedBlockers = () => {
            const jobs = KiloIndexing.listFleetJobs()
            return blockerIds.filter((id) => {
              const j = jobs.find((job) => job.id === id)
              return j?.state === "running" && j.activeFolderCount === 1
            }).length
          }
          expect(fake.inits.length).toBe(4)
          expect(activeLeasedBlockers()).toBe(4)

          const fifth = await KiloIndexing.fleetDatabaseAction({
            action: "index",
            includePaths: ["f5"],
            provider,
            model: f5Model,
            dimension,
          })
          expect(fifth.ok).toBe(true)
          const done5 = await waitJob(must(fifth.job, "5th job").id)
          expect(done5.state).toBe("completed_with_errors")
          expect(done5.failed).toBe(1)
          expect(done5.completedFolders).toBe(1)
          expect(done5.errors.length).toBe(1)
          expect(must(done5.errors[0]).relPath).toBe("f5")
          expect(must(done5.errors[0]).message).toContain("Indexing capacity busy: too many active fleet units")
          expect(fake.initsOf(f5Dir)).toBe(0)
          expect(fake.inits.length).toBe(4)
          expect(activeLeasedBlockers()).toBe(4)

          // Well past slotWaitMs, still no 5th engine and never more than 4 active leased fleet units.
          await new Promise((resolve) => setTimeout(resolve, slotWaitMs + 150))
          expect(fake.initsOf(f5Dir)).toBe(0)
          expect(fake.inits.length).toBe(4)
          expect(activeLeasedBlockers()).toBe(4)

          for (const id of blockerIds) {
            expect(KiloIndexing.cancelFleetJobs(id).ok).toBe(true)
          }
          await poll(async () => {
            const jobs = KiloIndexing.listFleetJobs()
            return blockerIds.every((id) => jobs.find((j) => j.id === id)?.state === "cancelled") ? true : undefined
          }, "blocker jobs did not reach cancelled state")
          // Allow fleetScanUnit finally microtasks (already scheduled on abort) to release all fleet leases.
          await new Promise((resolve) => setTimeout(resolve, 30))

          const retry = await KiloIndexing.fleetDatabaseAction({
            action: "index",
            includePaths: ["f5"],
            provider,
            model: f5Model,
            dimension,
          })
          expect(retry.ok).toBe(true)
          const retryDone = await waitJob(must(retry.job, "retry job").id)
          expect(retryDone.state).toBe("completed")
          expect(retryDone.errors).toEqual([])
          expect(fake.initsOf(f5Dir)).toBe(1)
        },
      })
    } finally {
      await cleanupArtifacts()
      cancelSpy.mockRestore()
    }
  }, 30_000)

  test("waiting 5th fleet scan proceeds within slotWaitMs once a blocker finishes and frees a lease", async () => {
    const fx = await makeFixture({
      folders: ["b1", "b2", "b3", "b4", "f5"],
      files: ["b1/a.ts", "b2/a.ts", "b3/a.ts", "b4/a.ts", "f5/a.ts"],
    })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    for (const rel of ["b1", "b2", "b3", "b4"]) await seedStore(fx.lancedbDir, path.join(dir, rel), ["a.ts"])
    const bDirs = ["b1", "b2", "b3", "b4"].map((rel) => path.join(dir, rel))
    const f5Dir = path.join(dir, "f5")
    const hooksMap = new Map<string, IndexingWorker.Hooks>()
    const fake = fakeWorkers({
      init: (unit, hooks) => {
        hooksMap.set(unit, hooks)
        if (unit === f5Dir) return st("Complete", "Indexed f5", 1, 1, 100)
        return st("In Progress", `Scanning ${path.basename(unit)}`, 0, 10, 0)
      },
      rescan: () => st("Complete", "Indexed target", 1, 1, 100),
    })
    const slotWaitMs = 8_000
    KiloIndexing.setFleetTimingForTests({ debounceMs: 30, slotWaitMs })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          await startFourBlockers(dir, fake)

          const fifth = await KiloIndexing.fleetDatabaseAction({
            action: "index",
            includePaths: ["f5"],
            provider,
            model: "target-5",
            dimension,
          })
          expect(fifth.ok).toBe(true)
          const job5Id = must(fifth.job, "5th job").id
          await new Promise((resolve) => setTimeout(resolve, 150))
          expect(fake.initsOf(f5Dir)).toBe(0)
          expect(fake.inits.length).toBe(4)

          const t0 = performance.now()
          must(hooksMap.get(must(bDirs[0], "b1 dir")), "b1 hooks").status(st("Complete", "Blocker 1 done", 1, 1, 100))
          await poll(
            async () => (fake.initsOf(f5Dir) === 1 ? true : undefined),
            "5th init did not start after slot freed",
            6_000,
          )
          expect(performance.now() - t0).toBeLessThan(slotWaitMs)

          const done5 = await waitJob(job5Id)
          expect(done5.state).toBe("completed")
          expect(done5.errors).toEqual([])
          expect(fake.initsOf(f5Dir)).toBe(1)

          for (const bDir of bDirs.slice(1)) {
            hooksMap.get(bDir)?.status(st("Complete", "Blocker complete", 1, 1, 100))
          }
          await poll(async () => {
            const jobs = KiloIndexing.listFleetJobs()
            return jobs.every((j) => j.state !== "running") ? true : undefined
          }, "all blocker jobs did not settle")
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)

  test("folder compact after config lancedb.directory change to dirB maintains dirB store and writes dirB sidecar only", async () => {
    const fx = await makeFixture({ folders: ["app"], files: ["app/a.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    const appDir = path.join(dir, "app")
    const dirA = fx.lancedbDir
    const dirB = path.join(fx.lanceTmp.path, "lanceB")
    await seedStore(dirA, appDir, ["a.ts", "stale-a.ts"])
    await seedStore(dirB, appDir, ["a.ts", "stale-b1.ts", "stale-b2.ts"])
    const appDbA = dbPathOf(dirA, appDir)
    const appDbB = dbPathOf(dirB, appDir)
    const appId = dbId(appDir)

    const origMaintain = IndexingWorker.maintainVector
    const calls: Array<Parameters<typeof IndexingWorker.maintainVector>> = []
    const spy = spyOn(IndexingWorker, "maintainVector").mockImplementation(async (input, opts) => {
      calls.push(opts === undefined ? [input] : [input, opts])
      return origMaintain(input, opts)
    })

    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const initial = await KiloIndexing.listDatabases()
          expect(path.resolve(initial.lancedbDirectory)).toBe(path.resolve(dirA))
          expect(
            must(
              initial.databases.find((d) => d.id === appId),
              "dirA app row",
            ).dbPath,
          ).toBe(appDbA)

          // Create coordinator while lancedb.directory = dirA and complete one compact on dirA.
          const cA = await KiloIndexing.runDatabaseAction({ id: appId, action: "compact" })
          expect(cA.ok).toBe(true)
          const doneA = await waitJob(must(cA.job, "dirA compact job").id)
          expect(doneA.state).toBe("completed")
          const tsA = must(
            (await readMaintenanceHistory(storageRoot)).entries[path.resolve(appDbA)]?.lastCompactedAt,
            "dirA sidecar lastCompactedAt",
          )
          expect(tsA).toBeGreaterThan(0)

          // Change config lancedb.directory to dirB and dispose with reason "config" (coordinator survives).
          const cfgPath = path.join(dir, "opencode.json")
          await Bun.write(
            cfgPath,
            JSON.stringify({
              $schema: "https://app.kilo.ai/config.json",
              plugin: ["@kilocode/kilo-indexing"],
              indexing: {
                enabled: true,
                provider,
                model: modelId,
                dimension,
                vectorStore: "lancedb",
                lancedb: { directory: dirB },
                "openai-compatible": { baseUrl: "http://127.0.0.1:9/v1", apiKey: "test-key" },
              },
            }),
          )
          await disposeInstance(dir, undefined, "config")

          const listedB = await KiloIndexing.listDatabases()
          expect(path.resolve(listedB.lancedbDirectory)).toBe(path.resolve(dirB))
          expect(
            must(
              listedB.databases.find((d) => d.id === appId),
              "dirB app row",
            ).dbPath,
          ).toBe(appDbB)

          calls.length = 0
          const cB = await KiloIndexing.runDatabaseAction({ id: appId, action: "compact" })
          expect(cB.ok).toBe(true)
          const doneB = await waitJob(must(cB.job, "dirB compact job").id)
          expect(doneB.state).toBe("completed")
          expect(doneB.errors).toEqual([])
          expect(doneB.completedFolders).toBe(1)

          expect(calls.length).toBeGreaterThanOrEqual(1)
          for (const [input, opts] of calls) {
            expect(input.dbPath).toBe(appDbB)
            expect(path.resolve(input.dbPath).startsWith(path.resolve(dirB) + path.sep)).toBe(true)
            expect(path.resolve(input.dbPath).startsWith(path.resolve(dirA) + path.sep)).toBe(false)
            expect(opts?.signal).toBeInstanceOf(AbortSignal)
          }

          const histB = await readMaintenanceHistory(storageRoot)
          const tsB = must(histB.entries[path.resolve(appDbB)]?.lastCompactedAt, "dirB sidecar lastCompactedAt")
          expect(Number.isFinite(tsB)).toBe(true)
          expect(tsB).toBeGreaterThan(0)
          expect(histB.entries[path.resolve(appDbA)]?.lastCompactedAt).toBe(tsA)
        },
      })
    } finally {
      spy.mockRestore()
      await cleanupArtifacts()
    }
  }, 30_000)

  test("fleet cancel/pause actions report unknown jobs and idle queues; invalid includePaths fails closed without queueing", async () => {
    const fx = await makeFixture({ folders: ["app"], files: ["app/a.ts"] })
    await using _lanceTmp = fx.lanceTmp
    await using tmp = fx.tmp
    const dir = tmp.path
    try {
      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const unknownCancel = await KiloIndexing.fleetDatabaseAction({ action: "cancel", jobId: "missing" })
          expect(unknownCancel.ok).toBe(false)
          expect(unknownCancel.message).toBe("Fleet job not found.")
          const unknownPause = await KiloIndexing.fleetDatabaseAction({ action: "pause", jobId: "missing" })
          expect(unknownPause.ok).toBe(false)
          expect(unknownPause.message).toBe("Fleet job not found.")
          const idleCancel = await KiloIndexing.fleetDatabaseAction({ action: "cancel" })
          expect(idleCancel.ok).toBe(true)
          expect(idleCancel.message).toBe("No running fleet jobs to cancel.")
          const idlePause = await KiloIndexing.fleetDatabaseAction({ action: "pause" })
          expect(idlePause.ok).toBe(true)
          expect(idlePause.message).toBe("No running fleet jobs to pause.")

          const before = KiloIndexing.listFleetJobs().length
          const badIndex = await KiloIndexing.fleetDatabaseAction({ action: "index", includePaths: ["../outside"] })
          expect(badIndex.ok).toBe(false)
          expect(badIndex.message).toBe("No matching folders for the selected includePaths.")
          expect(badIndex.job).toBeUndefined()
          const badMaint = await KiloIndexing.fleetDatabaseAction({ action: "compact", includePaths: ["../outside"] })
          expect(badMaint.ok).toBe(false)
          expect(badMaint.message).toBe("No matching folders for the selected includePaths.")
          expect(badMaint.job).toBeUndefined()
          expect(KiloIndexing.listFleetJobs().length).toBe(before)
        },
      })
    } finally {
      await cleanupArtifacts()
    }
  }, 30_000)
})
