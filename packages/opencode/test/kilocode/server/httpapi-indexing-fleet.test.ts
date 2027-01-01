import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import crypto from "node:crypto"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import {
  CacheManager,
  LanceDBVectorStore,
  invalidateVectorDatabaseCache,
  type EmbeddingProfile,
} from "@kilocode/kilo-indexing/engine"
import { ConfigProvider, Layer, Schema } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { ServerAuth } from "../../../src/server/auth"
import { HttpApiApp } from "../../../src/server/routes/instance/httpapi/server"
import { KiloIndexing } from "../../../src/kilocode/indexing"
import { IndexingWorker } from "../../../src/kilocode/indexing-worker-client"
import {
  FleetJobSchema,
  FleetVectorDatabasesPayload,
  MaintenanceQueueSchema,
  VectorDatabaseEntrySchema,
  VectorDatabaseListResponse,
  VectorDatabaseMutationResponse,
} from "../../../src/kilocode/server/httpapi/groups/indexing"
import { resetDatabase } from "../../fixture/db"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../../fixture/fixture"

const provider = "openai-compatible" as const
const modelId = "test-embed"
const dimension = 8
const profile: EmbeddingProfile = { provider, modelId, dimension }
const storageRoot = path.join(Global.Path.state, "indexing")
const cachedLanceEntry =
  "/home/vscode/.cache/kilo/packages/@lancedb/lancedb@0.26.2/node_modules/@lancedb/lancedb/dist/index.js"

const savedFlags = {
  password: Flag.KILO_SERVER_PASSWORD,
  username: Flag.KILO_SERVER_USERNAME,
}
const savedEnv: Record<string, string | undefined> = {}
const envKeys = [
  "KILO_SERVER_PASSWORD",
  "KILO_SERVER_USERNAME",
  "KILO_PLATFORM",
  "KILO_CONFIG_DIR",
  "KILO_DISABLE_CODEBASE_INDEXING",
  "KILO_LANCEDB_PATH",
] as const

const cleanupTasks: Array<() => Promise<void>> = []
const webs: Array<{ dispose: () => Promise<void> }> = []
const workerActivity = { factories: 0, pendingTimers: 0 }

async function tempDir(opts?: Parameters<typeof tmpdir>[0]) {
  const t = await tmpdir(opts)
  cleanupTasks.push(() => t[Symbol.asyncDispose]())
  return t
}

function must<T>(value: T | undefined | null, label = "value"): T {
  if (value == null) throw new Error(`Missing ${label}`)
  return value
}

function asRecord(value: unknown, label = "value"): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be a plain object`)
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = v
  return out
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  return asRecord(await res.json(), "response body")
}

function resolveLanceEntry(): string {
  const pkgDir = path.dirname(fileURLToPath(new URL("../../../../kilo-indexing/package.json", import.meta.url)))
  try {
    const resolved = Bun.resolveSync("@lancedb/lancedb", pkgDir)
    if (typeof resolved === "string" && existsSync(resolved)) return resolved
  } catch {
    // Fall back to verified pre-cached LanceDB entrypoint below.
  }
  return cachedLanceEntry
}

function basic(username: string, password: string) {
  return ServerAuth.header({ username, password }) ?? ""
}

function disposeWeb(web: { dispose: () => Promise<void> }): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(() => {
    console.warn("httpapi-indexing-fleet: router web handler dispose exceeded 3s")
    resolve()
  }, 3_000)
  timer.unref?.()
  return Promise.race([web.dispose(), promise]).finally(() => clearTimeout(timer))
}

function makeApp(input: { password?: string; username?: string }) {
  const web = HttpRouter.toWebHandler(
    HttpApiApp.routes.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            KILO_SERVER_PASSWORD: input.password,
            KILO_SERVER_USERNAME: input.username,
            KILO_EXPERIMENTAL_DISABLE_FILEWATCHER: "true",
          }),
        ),
      ),
    ),
    { disableLogger: true },
  )
  webs.push(web)

  return {
    request(url: string, init?: RequestInit) {
      return web.handler(new Request(new URL(url, "http://localhost"), init), HttpApiApp.context)
    },
  }
}

beforeEach(() => {
  for (const key of envKeys) savedEnv[key] = process.env[key]
  Flag.KILO_SERVER_PASSWORD = "secret"
  Flag.KILO_SERVER_USERNAME = undefined
  process.env["KILO_SERVER_PASSWORD"] = "secret"
  delete process.env["KILO_SERVER_USERNAME"]
  const lanceEntry = resolveLanceEntry()
  expect(existsSync(lanceEntry)).toBe(true)
  process.env["KILO_LANCEDB_PATH"] = lanceEntry
  delete process.env["KILO_PLATFORM"]
  delete process.env["KILO_DISABLE_CODEBASE_INDEXING"]
  expect(Global.Path.state.startsWith("/tmp/")).toBe(true)
  expect(Global.Path.state.startsWith("/home/vscode")).toBe(false)
  expect(storageRoot.startsWith(`${Global.Path.state}${path.sep}`)).toBe(true)
  invalidateVectorDatabaseCache()
})

afterEach(async () => {
  // 1. Cancel fleet jobs and reset fleet timings while worker override and temp dirs are still live.
  KiloIndexing.cancelFleetJobs()
  KiloIndexing.setFleetTimingForTests()

  // 2. Dispose HTTP routers before instances, override/mock resets, and temp dir deletion.
  for (const web of webs.splice(0).reverse()) {
    try {
      await disposeWeb(web)
    } catch (err) {
      console.warn("httpapi-indexing-fleet: router web dispose failed during teardown", err)
    }
  }

  // 3. Dispose instances (retires live units and coordinators) while fake IndexingWorker override is
  // still active, then drain in-flight/queued unit boots while fixture dirs still exist, and dispose
  // once more to retire anything that reached startUnit during the drain. Polling published fake
  // factory/timer counters with a deadline avoids fixed sleeps and deleted-dir realpath ENOENTs.
  try {
    await disposeAllInstances()
    let lastCount = -1
    let quietTicks = 0
    await poll(
      () => {
        const count = workerActivity.factories
        if (workerActivity.pendingTimers === 0 && count === lastCount) quietTicks++
        else {
          quietTicks = 0
          lastCount = count
        }
        return quietTicks >= 3 ? true : undefined
      },
      "indexing worker activity did not settle",
      3_000,
    )
  } catch (err) {
    console.warn("httpapi-indexing-fleet: worker settle drain failed during teardown", err)
  }
  try {
    await disposeAllInstances()
  } catch (err) {
    console.warn("httpapi-indexing-fleet: post-drain disposeAllInstances failed during teardown", err)
  }

  // 4. Restore worker override, module mocks, flags, and env only after instances and routers are gone.
  IndexingWorker.override()
  mock.restore()
  invalidateVectorDatabaseCache()
  Flag.KILO_SERVER_PASSWORD = savedFlags.password
  Flag.KILO_SERVER_USERNAME = savedFlags.username
  for (const key of envKeys) {
    const v = savedEnv[key]
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }

  // 5. storageRoot lives under isolated temp XDG_STATE_HOME; refresh cache before removing temp dirs.
  invalidateVectorDatabaseCache()

  // 6. Delete temp dirs last among filesystem cleanups, each individually guarded and logged.
  for (const task of cleanupTasks.splice(0).reverse()) {
    try {
      await task()
    } catch (err) {
      console.warn("httpapi-indexing-fleet: temp dir cleanup failed during teardown", err)
    }
  }

  // 7. Reset in-memory test database, logging on failure rather than masking teardown progress.
  try {
    await resetDatabase()
  } catch (err) {
    console.warn("httpapi-indexing-fleet: resetDatabase failed during teardown", err)
  }
})

async function makeHttpFixture() {
  const lanceTmp = await tempDir()
  const lancedbDir = lanceTmp.path
  const tmp = await tempDir({
    git: true,
    config: {
      plugin: ["@kilocode/kilo-indexing"],
      indexing: {
        enabled: true,
        provider,
        model: modelId,
        dimension,
        vectorStore: "lancedb",
        lancedb: { directory: lancedbDir },
        "openai-compatible": { baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-test" },
      },
    },
  })
  const dir = tmp.path
  process.env["KILO_CONFIG_DIR"] = tmp.path
  const folder = path.join(dir, "projA")
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, "a.ts"), "export const a = 1\n")

  const store = new LanceDBVectorStore(folder, dimension, lancedbDir, profile)
  await store.initialize()
  await store.upsertPoints([
    {
      id: crypto.randomUUID(),
      vector: [0.9, 0.43588989435406733, 0, 0, 0, 0, 0, 0],
      payload: { filePath: "a.ts", fileHash: "h1", codeChunk: "export const a = 1", startLine: 1, endLine: 1 },
    },
  ])
  await store.markIndexingPartial({ failedFiles: 1, message: "fixture partial failure" })
  await store.close()

  const cache = new CacheManager(storageRoot, folder, profile)
  await cache.initialize()
  cache.updateHash(path.join(folder, "a.ts"), "h1")
  await cache.flush()
  invalidateVectorDatabaseCache()
  return { dir, lancedbDir }
}

function makeMaxJob(): KiloIndexing.FleetJobSnapshot {
  const base: KiloIndexing.FleetJobSnapshot = {
    id: "job-max-1",
    workspaceRoot: "/ws",
    profile: { provider, modelId, dimension },
    action: "index",
    trigger: "manual",
    state: "running",
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    completedAt: 1_700_000_002_000,
    totalFolders: 5,
    completedFolders: 2,
    queuedPriority: 1,
    queuedBackground: 2,
    activeFolderCount: 1,
    currentFolder: "projA",
    active: [
      { relPath: "projA", phase: "scan", processedFiles: 3, totalFiles: 10 },
      { relPath: "projB", phase: "starting" },
      { relPath: "projC", phase: "prune", processedFiles: 0, totalFiles: 2 },
      { relPath: "projD", phase: "compact", processedFiles: 1, totalFiles: 4 },
    ],
    priorityPaths: ["projA", "projB"],
    reclaimedBytes: 1234,
    removedFiles: 5,
    removedChunks: 99,
    failed: 1,
    errors: [{ relPath: "projA/a.ts", message: "embed failed" }],
    deduped: true,
    rootFallbackState: "queued",
    includeRootFallback: true,
  }
  return base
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

function fakeWorkers() {
  const inits: string[] = []
  const rescans: string[] = []
  IndexingWorker.override((dir, _root, hooks) => {
    workerActivity.factories++
    const unit = path.resolve(dir)
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const done = st("Complete", `Indexed ${path.basename(unit)}`, 2, 2, 100)
    return {
      async init() {
        inits.push(unit)
        const handle = setTimeout(() => {
          if (timers.delete(handle)) workerActivity.pendingTimers--
          hooks.status(done)
        }, 5)
        timers.add(handle)
        workerActivity.pendingTimers++
        return st("In Progress", `Scanning ${path.basename(unit)}`, 0, 2, 0)
      },
      async search() {
        return []
      },
      async rescan() {
        rescans.push(unit)
        return done
      },
      async dispose() {
        for (const handle of timers) clearTimeout(handle)
        workerActivity.pendingTimers -= timers.size
        timers.clear()
      },
    }
  })
  return { inits, rescans }
}

async function poll<T>(
  read: () => Promise<T | undefined> | T | undefined,
  message: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await read()
    if (found !== undefined) return found
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function waitJob(jobId: string, timeoutMs = 15_000): Promise<KiloIndexing.FleetJobSnapshot> {
  return poll(
    () => {
      const job = KiloIndexing.listFleetJobs().find((j) => j.id === jobId)
      return job && job.state !== "running" ? job : undefined
    },
    `Fleet job ${jobId} did not finish`,
    timeoutMs,
  )
}

function post(
  fxDir: string,
  body: unknown,
  opts?: { auth?: string; dir?: string | null; query?: string; path?: string },
) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (opts?.dir !== null) headers["x-kilo-directory"] = opts?.dir ?? fxDir
  if (opts?.auth) headers["authorization"] = opts.auth
  const qs = opts?.query ? `?${opts.query}` : ""
  return {
    url: `${opts?.path ?? "/indexing/databases/fleet"}${qs}`,
    init: { method: "POST", headers, body: JSON.stringify(body) },
  }
}

function assertMutationTotalsAndMaintenance(body: Record<string, unknown>) {
  for (const k of [
    "totalDiskBytes",
    "workspaceDiskBytes",
    "snapshotDiskBytes",
    "externalDiskBytes",
    "reclaimableBytes",
    "activeMaintenanceCount",
  ] as const) {
    expect(typeof body[k]).toBe("number")
  }
  expect(typeof body.workspacePath).toBe("string")
  expect(typeof body.lancedbDirectory).toBe("string")
  expect(Array.isArray(body.fleet)).toBe(true)
  const maint = asRecord(body.maintenance, "maintenance")
  expect(Array.isArray(maint.items)).toBe(true)
  expect(typeof maint.queued).toBe("number")
  expect(typeof maint.running).toBe("number")
}

describe("indexing fleet schemas and HTTP API", () => {
  test("1. VectorDatabaseListResponse and VectorDatabaseEntrySchema round-trip real listDatabases fields", async () => {
    const fx = await makeHttpFixture()
    const listed = await provideTestInstance({ directory: fx.dir, fn: () => KiloIndexing.listDatabases() })
    const encoded = Schema.encodeSync(VectorDatabaseListResponse)(listed)
    const decoded = Schema.decodeUnknownSync(VectorDatabaseListResponse)(encoded)

    expect(listed.databases.length).toBeGreaterThan(0)
    const partial = must(
      listed.databases.find((d) => !d.complete && d.chunkCount > 0),
      "partial row",
    )
    expect(partial.partialReason).toBeDefined()
    expect(partial.workerLoaded).toBe(false)
    const decodedPartial = must(
      decoded.databases.find((d) => d.id === partial.id),
      "decoded partial row",
    )
    expect(decodedPartial.workerLoaded).toBe(false)
    expect(decodedPartial.partialReason).toBe(partial.partialReason)

    for (const [i, orig] of listed.databases.entries()) {
      const got = must(decoded.databases[i], `decoded.databases[${i}]`)
      for (const key of [
        "id",
        "name",
        "kind",
        "workspacePath",
        "isWholeWorkspace",
        "provider",
        "modelId",
        "dimension",
        "complete",
        "chunkCount",
        "fileCount",
        "diskBytes",
        "updatedAt",
        "inWorkspace",
        "running",
        "dbPath",
        "dbName",
        "cachePath",
        "watcherMode",
        "incompleteFiles",
        "lastScanError",
        "partialReason",
        "workerLoaded",
        "hashCacheCount",
        "reclaimableBytes",
        "lastCompactedAt",
        "lastReclaimedBytes",
      ] as const) {
        expect(got[key]).toBe(orig[key])
      }
      expect(got.includePaths).toEqual(orig.includePaths)
      expect(got.sourceIds).toEqual(orig.sourceIds)
      expect(got.constituentIds).toEqual(orig.constituentIds)
      expect(got.status).toEqual(orig.status)
    }

    expect(decoded.workspacePath).toBe(listed.workspacePath)
    expect(decoded.lancedbDirectory).toBe(listed.lancedbDirectory)
    expect(decoded.totalDiskBytes).toBe(listed.totalDiskBytes)
    for (const key of [
      "workspaceDiskBytes",
      "snapshotDiskBytes",
      "externalDiskBytes",
      "reclaimableBytes",
      "activeMaintenanceCount",
    ] as const) {
      expect(typeof decoded[key]).toBe("number")
      expect(decoded[key]).toBe(listed[key])
    }
    expect(decoded.fleet).toEqual(listed.fleet)
    expect(Array.isArray(decoded.fleet)).toBe(true)
    expect(decoded.maintenance).toEqual(listed.maintenance)
    expect(decoded.maintenance?.items).toEqual(listed.maintenance.items)
    expect(decoded.maintenance?.queued).toBe(listed.maintenance.queued)

    const one = Schema.decodeUnknownSync(VectorDatabaseEntrySchema)(
      Schema.encodeSync(VectorDatabaseEntrySchema)(partial),
    )
    expect(one.workerLoaded).toBe(false)
    expect(one.partialReason).toBe(partial.partialReason)
    expect(one.status).toEqual(partial.status)
    expect(one.incompleteFiles).toBe(partial.incompleteFiles)
  })

  test("2. FleetJobSchema and MaintenanceQueueSchema round-trip all literal variants with zero field loss", () => {
    const base = makeMaxJob()
    const variants: KiloIndexing.FleetJobSnapshot[] = [base]
    for (const action of ["index", "rescan", "compact", "prune", "clean"] as const) {
      for (const trigger of ["manual", "auto"] as const) {
        for (const state of ["running", "completed", "completed_with_errors", "cancelled"] as const) {
          for (const rootFallbackState of ["queued", "running", "completed", "cancelled", "error"] as const) {
            variants.push({
              ...base,
              action,
              trigger,
              state,
              rootFallbackState,
              deduped: false,
              includeRootFallback: false,
            })
          }
        }
      }
    }
    const minimal: KiloIndexing.FleetJobSnapshot = {
      id: "job-min-1",
      workspaceRoot: "/ws",
      profile: { provider, modelId, dimension },
      action: "clean",
      trigger: "auto",
      state: "cancelled",
      startedAt: 1,
      updatedAt: 2,
      totalFolders: 1,
      completedFolders: 0,
      queuedPriority: 0,
      queuedBackground: 1,
      activeFolderCount: 1,
      active: [{ relPath: "projZ", phase: "starting" }],
      priorityPaths: [],
      reclaimedBytes: 0,
      removedFiles: 0,
      removedChunks: 0,
      failed: 0,
      errors: [],
      includeRootFallback: false,
    }
    variants.push(minimal)
    expect(variants).toHaveLength(202)

    for (const job of variants) {
      const encoded = Schema.encodeSync(FleetJobSchema)(job)
      const decoded = Schema.decodeUnknownSync(FleetJobSchema)(encoded)
      expect(decoded).toEqual(job)
      expect(JSON.stringify(decoded)).toBe(JSON.stringify(job))
    }

    const q: KiloIndexing.MaintenanceQueueSnapshot = {
      queued: 2,
      running: 1,
      current: "/lancedb/a",
      items: [
        { dbPath: "/lancedb/a", kind: "compact", state: "running", unitDir: "/ws/a", deferrals: 0 },
        { dbPath: "/lancedb/b", kind: "prune", state: "queued", unitDir: "/ws/b", deferrals: 3 },
        { dbPath: "/lancedb/c", kind: "clean", state: "queued", unitDir: "/ws/c" },
      ],
    }
    const decodedQ = Schema.decodeUnknownSync(MaintenanceQueueSchema)(Schema.encodeSync(MaintenanceQueueSchema)(q))
    expect(decodedQ).toEqual(q)
    expect(JSON.stringify(decodedQ)).toBe(JSON.stringify(q))

    const emptyQ: KiloIndexing.MaintenanceQueueSnapshot = { queued: 0, running: 0, items: [] }
    const decodedEmptyQ = Schema.decodeUnknownSync(MaintenanceQueueSchema)(
      Schema.encodeSync(MaintenanceQueueSchema)(emptyQ),
    )
    expect(decodedEmptyQ).toEqual(emptyQ)
    expect(JSON.stringify(decodedEmptyQ)).toBe(JSON.stringify(emptyQ))

    const dirty = { ...base, extraTop: "nope", active: [{ relPath: "projA", phase: "scan" as const, extraNested: 1 }] }
    const enc = Schema.encodeSync(FleetJobSchema)(dirty)
    expect("extraTop" in enc).toBe(false)
    expect(enc.active.at(0)).toEqual({ relPath: "projA", phase: "scan" })
  })

  test("3. VectorDatabaseMutationResponse round-trips real fleetDatabaseAction results and maximal job", async () => {
    const fx = await makeHttpFixture()
    await provideTestInstance({
      directory: fx.dir,
      fn: async () => {
        const cancelRes = await KiloIndexing.fleetDatabaseAction({ action: "cancel" })
        expect(cancelRes.ok).toBe(true)
        const decCancel = Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(
          Schema.encodeSync(VectorDatabaseMutationResponse)(cancelRes),
        )
        expect(decCancel.ok).toBe(true)
        expect(decCancel.message).toBe(cancelRes.message)
        expect(decCancel.databases).toEqual(cancelRes.databases)
        expect(decCancel.fleet).toEqual(cancelRes.fleet)
        expect(decCancel.maintenance).toEqual(cancelRes.maintenance)
        for (const key of [
          "workspacePath",
          "lancedbDirectory",
          "totalDiskBytes",
          "workspaceDiskBytes",
          "snapshotDiskBytes",
          "externalDiskBytes",
          "reclaimableBytes",
          "activeMaintenanceCount",
        ] as const) {
          expect(decCancel[key]).toBeDefined()
          expect(decCancel[key]).toBe(cancelRes[key])
        }
        expect(decCancel.job).toBeUndefined()

        const compactRes = await KiloIndexing.fleetDatabaseAction({
          action: "compact",
          includePaths: ["definitely-missing-subdir-xyz"],
        })
        expect(compactRes.ok).toBe(false)
        expect(compactRes.message).toBe("No matching folder databases to compact.")
        const decCompact = Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(
          Schema.encodeSync(VectorDatabaseMutationResponse)(compactRes),
        )
        expect(decCompact.ok).toBe(false)
        expect(decCompact.message).toBe(compactRes.message)
        expect(decCompact.databases).toEqual(compactRes.databases)
        expect(decCompact.fleet).toEqual(compactRes.fleet)
        expect(decCompact.maintenance).toEqual(compactRes.maintenance)
        for (const key of [
          "workspacePath",
          "lancedbDirectory",
          "totalDiskBytes",
          "workspaceDiskBytes",
          "snapshotDiskBytes",
          "externalDiskBytes",
          "reclaimableBytes",
          "activeMaintenanceCount",
        ] as const) {
          expect(decCompact[key]).toBeDefined()
          expect(decCompact[key]).toBe(compactRes[key])
        }
        expect(decCompact.job).toBeUndefined()

        const base = makeMaxJob()
        const withJob = { ...compactRes, job: base }
        const decWithJob = Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(
          Schema.encodeSync(VectorDatabaseMutationResponse)(withJob),
        )
        expect(decWithJob.job).toEqual(base)
        expect(decWithJob.job?.rootFallbackState).toBe("queued")
        const decJob = must(decWithJob.job, "decoded job")
        expect(decJob.active).toHaveLength(4)
        expect(decJob.profile).toEqual(base.profile)
      },
    })
  })

  test("4. FleetVectorDatabasesPayload uses mutable arrays and validates action and dimension", () => {
    const decoded = Schema.decodeUnknownSync(FleetVectorDatabasesPayload)({
      action: "compact",
      includePaths: ["projA"],
      priorityPaths: ["projA"],
      provider,
      model: modelId,
      dimension: 8,
      includeRootFallback: true,
      jobId: "j-1",
    })
    if (decoded.includePaths) decoded.includePaths.push("projB")
    const input: KiloIndexing.FleetDatabaseActionInput = decoded
    expect(input.includePaths).toEqual(["projA", "projB"])
    expect(input.dimension).toBe(8)
    expect(Array.isArray(decoded.includePaths)).toBe(true)
    expect(Array.isArray(decoded.priorityPaths)).toBe(true)

    const reencoded = Schema.decodeUnknownSync(FleetVectorDatabasesPayload)(
      Schema.encodeSync(FleetVectorDatabasesPayload)(input),
    )
    expect(reencoded).toEqual(input)

    const decodeAction = (action: unknown) => Schema.decodeUnknownSync(FleetVectorDatabasesPayload)({ action })
    for (const action of ["index", "rescan", "compact", "prune", "clean", "cancel", "pause"] as const) {
      expect(decodeAction(action).action).toBe(action)
    }
    expect(() => decodeAction("bogus")).toThrow()

    const decodeDim = (dim: unknown) =>
      Schema.decodeUnknownSync(FleetVectorDatabasesPayload)(
        dim === undefined ? { action: "index" } : { action: "index", dimension: dim },
      )
    expect(() => decodeDim(0)).toThrow()
    expect(() => decodeDim(-2)).toThrow()
    expect(() => decodeDim(2.5)).toThrow()
    expect(decodeDim(null).dimension).toBe(null)
    expect(decodeDim(8).dimension).toBe(8)
    expect(decodeDim(undefined).dimension).toBeUndefined()

    const runCheck: (i: KiloIndexing.FleetDatabaseActionInput) => unknown = KiloIndexing.fleetDatabaseAction
    expect(typeof runCheck).toBe("function")
  })

  test("5a. HTTP 401 unauthenticated on secured and passwordless REQUIRED_AUTH paths", async () => {
    const fx = await makeHttpFixture()
    const secured = makeApp({ password: "secret" })

    const noCred = await secured.request(...reqArgs(post(fx.dir, { action: "cancel" })))
    expect(noCred.status).toBe(401)
    await noCred.text()

    const wrongCred = await secured.request(
      ...reqArgs(post(fx.dir, { action: "cancel" }, { auth: basic("kilo", "wrong") })),
    )
    expect(wrongCred.status).toBe(401)
    await wrongCred.text()

    const unauthGet = await secured.request("/indexing/databases", {
      method: "GET",
      headers: { "x-kilo-directory": fx.dir },
    })
    expect(unauthGet.status).toBe(401)
    await unauthGet.text()

    Flag.KILO_SERVER_PASSWORD = undefined
    delete process.env["KILO_SERVER_PASSWORD"]
    try {
      const noAuth = makeApp({})
      const fleetNoAuth = await noAuth.request(...reqArgs(post(fx.dir, { action: "cancel" })))
      expect(fleetNoAuth.status).toBe(401)
      await fleetNoAuth.text()

      const actionNoAuth = await noAuth.request(
        ...reqArgs(post(fx.dir, { id: "nonexistent-db-id", action: "pause" }, { path: "/indexing/databases/action" })),
      )
      expect(actionNoAuth.status).toBe(401)
      await actionNoAuth.text()

      const createNoAuth = await noAuth.request(
        ...reqArgs(
          post(fx.dir, { includePaths: ["missing-subdir"], startNow: false }, { path: "/indexing/databases" }),
        ),
      )
      expect(createNoAuth.status).toBe(401)
      await createNoAuth.text()

      const mergeNoAuth = await noAuth.request(
        ...reqArgs(
          post(
            fx.dir,
            { name: "httpapi-merge", sourceIds: ["a", "b"], mode: "virtual" },
            { path: "/indexing/databases/merge" },
          ),
        ),
      )
      expect(mergeNoAuth.status).toBe(401)
      await mergeNoAuth.text()
    } finally {
      Flag.KILO_SERVER_PASSWORD = "secret"
      process.env["KILO_SERVER_PASSWORD"] = "secret"
    }
  })

  test("5b. Basic auth cancel and missing-path compact return 200 with full extended fields", async () => {
    const fx = await makeHttpFixture()
    const secured = makeApp({ password: "secret" })
    const auth = basic("kilo", "secret")

    const cancelReq = post(fx.dir, { action: "cancel" }, { auth })
    const cancelHttp = await secured.request(cancelReq.url, cancelReq.init)
    expect(cancelHttp.status).toBe(200)
    const body = await jsonBody(cancelHttp)
    expect(body.ok).toBe(true)
    expect(typeof body.message).toBe("string")
    expect(Array.isArray(body.databases)).toBe(true)
    assertMutationTotalsAndMaintenance(body)
    expect(() => Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(body)).not.toThrow()

    const compactReq = post(fx.dir, { action: "compact", includePaths: ["missing-fleet-subdir-xyz"] }, { auth })
    const compactHttp = await secured.request(compactReq.url, compactReq.init)
    expect(compactHttp.status).toBe(200)
    const cbody = await jsonBody(compactHttp)
    expect(cbody.ok).toBe(false)
    expect(Array.isArray(cbody.databases)).toBe(true)
    expect(cbody.message).toBe("No matching folder databases to compact.")
    expect(cbody.maintenance).toBeDefined()
    assertMutationTotalsAndMaintenance(cbody)
    expect(() => Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(cbody)).not.toThrow()
  })

  test("5c. WorkspaceRoutingQuery accepts directory and workspace query params with Basic auth", async () => {
    const fx = await makeHttpFixture()
    const secured = makeApp({ password: "secret" })
    const auth = basic("kilo", "secret")

    const dirOnly = post(
      fx.dir,
      { action: "cancel" },
      { auth, dir: null, query: `directory=${encodeURIComponent(fx.dir)}` },
    )
    const dirOnlyRes = await secured.request(dirOnly.url, dirOnly.init)
    expect(dirOnlyRes.status).toBe(200)
    const dirOnlyBody = await jsonBody(dirOnlyRes)
    expect(dirOnlyBody.ok).toBe(true)

    // `workspace` is declared in WorkspaceRoutingQuery (so HttpApi does not reject it with 400).
    // Empty workspace param is falsy in selectedWorkspaceID, so local routing falls back to `?directory=`.
    const emptyWs = post(
      fx.dir,
      { action: "cancel" },
      { auth, dir: null, query: `directory=${encodeURIComponent(fx.dir)}&workspace=` },
    )
    const emptyWsRes = await secured.request(emptyWs.url, emptyWs.init)
    expect(emptyWsRes.status).toBe(200)
    const emptyWsBody = await jsonBody(emptyWsRes)
    expect(emptyWsBody.ok).toBe(true)

    // A non-empty workspace ID is treated as a Workspace ID by WorkspaceRoutingMiddleware (not a directory path):
    // schema accepts the string (no 400), then middleware reports missing workspace (500) before handler.
    const unknownWs = post(fx.dir, { action: "cancel" }, { auth, query: "workspace=wrk_missing_fleet_test" })
    const unknownWsRes = await secured.request(unknownWs.url, unknownWs.init)
    expect(unknownWsRes.status).toBe(500)
    expect(await unknownWsRes.text()).toContain("Workspace not found")

    const headerAndQuery = post(
      fx.dir,
      { action: "cancel" },
      { auth, query: `directory=${encodeURIComponent(fx.dir)}` },
    )
    const headerAndQueryRes = await secured.request(headerAndQuery.url, headerAndQuery.init)
    expect(headerAndQueryRes.status).toBe(200)
    expect((await jsonBody(headerAndQueryRes)).ok).toBe(true)
  })

  test("5d. Invalid fleet payloads return 400 with Basic auth instead of 401", async () => {
    const fx = await makeHttpFixture()
    const secured = makeApp({ password: "secret" })
    const auth = basic("kilo", "secret")

    for (const payload of [{}, { action: "unknown-action" }, { action: "compact", dimension: 0 }]) {
      const req = post(fx.dir, payload, { auth })
      const res = await secured.request(req.url, req.init)
      expect(res.status).toBe(400)
      await res.text()
    }
  })

  test("5e. Real HTTP GET /indexing/databases returns extended fields and preserves partialReason", async () => {
    const fx = await makeHttpFixture()
    const listed = await provideTestInstance({ directory: fx.dir, fn: () => KiloIndexing.listDatabases() })
    const partialListed = must(
      listed.databases.find((d) => !d.complete && d.chunkCount > 0),
      "partial listed row",
    )
    const secured = makeApp({ password: "secret" })
    const auth = basic("kilo", "secret")

    const res = await secured.request("/indexing/databases", {
      method: "GET",
      headers: { "x-kilo-directory": fx.dir, authorization: auth },
    })
    expect(res.status).toBe(200)
    const body = await jsonBody(res)
    expect(Array.isArray(body.databases)).toBe(true)
    expect(Array.isArray(body.fleet)).toBe(true)
    for (const k of [
      "workspaceDiskBytes",
      "snapshotDiskBytes",
      "externalDiskBytes",
      "totalDiskBytes",
      "activeMaintenanceCount",
    ] as const) {
      expect(typeof body[k]).toBe("number")
    }
    const maint = asRecord(body.maintenance, "maintenance")
    expect(Array.isArray(maint.items)).toBe(true)
    const decoded = Schema.decodeUnknownSync(VectorDatabaseListResponse)(body)
    expect(decoded.databases).toHaveLength(listed.databases.length)
    const decodedPartial = must(
      decoded.databases.find((d) => d.id === partialListed.id),
      "decoded HTTP partial row",
    )
    expect(decodedPartial.partialReason).toBe(partialListed.partialReason)
    expect(decodedPartial.workerLoaded).toBe(false)
  })

  test("5f. Real HTTP fleet index job serializes full job and completes on fake workers without root fallback", async () => {
    const fx = await makeHttpFixture()
    const fake = fakeWorkers()
    const rootResolved = path.resolve(fx.dir)
    const projAResolved = path.resolve(path.join(fx.dir, "projA"))
    const secured = makeApp({ password: "secret" })
    const auth = basic("kilo", "secret")

    try {
      await provideTestInstance({
        directory: fx.dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
        },
      })
      // Warm the HTTP instance context (InstanceContextMiddleware store.load / bootstrap may auto-init root indexing).
      const warm = await secured.request("/indexing/databases", {
        method: "GET",
        headers: { "x-kilo-directory": fx.dir, authorization: auth },
      })
      expect(warm.status).toBe(200)
      await warm.text()

      // Poll published unit status instead of a fixed sleep: fake root status only reaches "Complete"
      // after init() recorded rootResolved and its 5ms status timer fired. provideTestInstance's finally
      // then disposes/retires that warm-up unit before we reset the init log below.
      await provideTestInstance({
        directory: fx.dir,
        fn: async () => {
          await poll(async () => {
            const status = await KiloIndexing.current()
            return status.state === "Complete" && fake.inits.includes(rootResolved) ? true : undefined
          }, "Warm-up root unit did not reach Complete status")
        },
      })
      // Baseline is reset only after warm-up root indexing has settled and its unit was retired, so any
      // root init recorded after this point is caused by POST /fleet or its fleet job, never warm-up.
      fake.inits.splice(0)

      const req = post(
        fx.dir,
        {
          action: "index",
          includePaths: ["projA"],
          priorityPaths: ["projA"],
          includeRootFallback: false,
          provider: "openai-compatible",
          model: modelId,
          dimension,
        },
        { auth },
      )
      const res = await secured.request(req.url, req.init)
      expect(res.status).toBe(200)
      const body = await jsonBody(res)
      if (body.ok !== true) throw new Error(`Expected fleet index ok=true, got message=${String(body.message)}`)
      expect(body.ok).toBe(true)
      expect(body.job).toBeDefined()
      const decoded = Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(body)
      const job = must(decoded.job, "decoded.job")
      expect(typeof job.id).toBe("string")
      expect(job.id.length).toBeGreaterThan(0)
      expect(job.action).toBe("index")
      expect(job.includeRootFallback).toBe(false)
      expect(job.totalFolders).toBe(1)
      expect(job.rootFallbackState).toBeUndefined()
      expect(Array.isArray(job.priorityPaths)).toBe(true)
      expect(job.priorityPaths).toContain("projA")
      expect(job.profile).toEqual({ provider: "openai-compatible", modelId: "test-embed", dimension: 8 })
      expect(Array.isArray(job.active)).toBe(true)

      const rawJob = asRecord(body.job, "raw body.job")
      expect(rawJob.action).toBe("index")
      expect(rawJob.includeRootFallback).toBe(false)
      expect(typeof rawJob.id).toBe("string")

      const doneJob = await provideTestInstance({ directory: fx.dir, fn: () => waitJob(job.id) })
      expect(doneJob.state).toBe("completed")
      expect(doneJob.errors).toEqual([])
      expect(doneJob.totalFolders).toBe(1)
      expect(doneJob.rootFallbackState).toBeUndefined()
      const jobInits = fake.inits.slice(0)
      expect(jobInits.length).toBeGreaterThan(0)
      expect(jobInits).toContain(projAResolved)
      expect(jobInits).not.toContain(rootResolved)
      expect(jobInits.filter((d) => d === rootResolved)).toEqual([])
    } finally {
      KiloIndexing.cancelFleetJobs()
    }
  })

  test("5g. Bonus: Basic-auth 200 on the 3 pre-existing endpoints preserves scenario predicates", async () => {
    const fx = await makeHttpFixture()
    const secured = makeApp({ password: "secret" })
    const auth = basic("kilo", "secret")

    // Exact bodies from httpapi-exercise-scenarios.ts `.at(...)` blocks.
    const createReq = post(
      fx.dir,
      { includePaths: ["missing-subdir"], startNow: false },
      { auth, path: "/indexing/databases" },
    )
    const createRes = await secured.request(createReq.url, createReq.init)
    expect(createRes.status).toBe(200)
    const createBody = await jsonBody(createRes)
    expect(typeof createBody.ok).toBe("boolean")
    expect(Array.isArray(createBody.databases)).toBe(true)
    expect(() => Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(createBody)).not.toThrow()

    const actionReq = post(
      fx.dir,
      { id: "nonexistent-db-id", action: "pause" },
      { auth, path: "/indexing/databases/action" },
    )
    const actionRes = await secured.request(actionReq.url, actionReq.init)
    expect(actionRes.status).toBe(200)
    const actionBody = await jsonBody(actionRes)
    expect(actionBody.ok).toBe(false)
    expect(Array.isArray(actionBody.databases)).toBe(true)
    expect(() => Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(actionBody)).not.toThrow()

    const mergeReq = post(
      fx.dir,
      { name: "httpapi-merge", sourceIds: ["a", "b"], mode: "virtual" },
      { auth, path: "/indexing/databases/merge" },
    )
    const mergeRes = await secured.request(mergeReq.url, mergeReq.init)
    expect(mergeRes.status).toBe(200)
    const mergeBody = await jsonBody(mergeRes)
    expect(mergeBody.ok).toBe(false)
    expect(Array.isArray(mergeBody.databases)).toBe(true)
    expect(() => Schema.decodeUnknownSync(VectorDatabaseMutationResponse)(mergeBody)).not.toThrow()
  })
})

function reqArgs(input: { url: string; init: RequestInit }): [string, RequestInit] {
  return [input.url, input.init]
}
