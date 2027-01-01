import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import crypto from "node:crypto"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  CacheManager,
  LanceDBVectorStore,
  computeLanceDBName,
  discoverVectorDatabases,
  invalidateVectorDatabaseCache,
  readCollections,
  removeCollection,
  upsertCollection,
  type EmbeddingProfile,
  type VectorDatabaseInfo,
  type VectorStoreSearchResult,
} from "@kilocode/kilo-indexing/engine"
import { Global } from "@opencode-ai/core/global"
import { KiloIndexing } from "../../src/kilocode/indexing"
import {
  mapPrefixToUnit,
  mergeHits,
  planMembers,
  planStores,
  searchStores,
  setFederationTimingForTests,
  type BatchResult,
  type MergeOptions,
  type PlanStoresOptions,
  type StorePlan,
  type StorePlanResult,
} from "../../src/kilocode/indexing-federation"
import { IndexingWorker } from "../../src/kilocode/indexing-worker-client"
import type { SearchVectorInput } from "../../src/kilocode/indexing-worker-protocol"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

const provider = "openai-compatible" as const
const modelId = "test-embed"
const dimension = 8
const profile: EmbeddingProfile = { provider, modelId, dimension }
const storageRoot = path.join(Global.Path.state, "indexing")
const cachedLanceEntry =
  "/home/vscode/.cache/kilo/packages/@lancedb/lancedb@0.26.2/node_modules/@lancedb/lancedb/dist/index.js"

type Row = VectorDatabaseInfo
type ColInput = Parameters<typeof upsertCollection>[1]
const createdCollections: string[] = []
const cleanupTasks: Array<() => Promise<void>> = []
const stopServers: Array<() => void> = []

const savedEnv: Record<string, string | undefined> = {}
const envKeys = ["KILO_PLATFORM", "KILO_CONFIG_DIR", "KILO_DISABLE_CODEBASE_INDEXING", "KILO_LANCEDB_PATH"] as const

function must<T>(value: T | undefined | null, label = "value"): T {
  if (value == null) throw new Error(`Missing ${label}`)
  return value
}

function keepTmp(t: { [Symbol.asyncDispose](): Promise<void> }): void {
  cleanupTasks.push(() => t[Symbol.asyncDispose]())
}

async function tempDir(opts?: Parameters<typeof tmpdir>[0]) {
  const t = await tmpdir(opts)
  keepTmp(t)
  return t
}

function resolveLanceEntry(): string {
  const pkgDir = path.dirname(fileURLToPath(new URL("../../../kilo-indexing/package.json", import.meta.url)))
  try {
    const resolved = Bun.resolveSync("@lancedb/lancedb", pkgDir)
    if (typeof resolved === "string" && existsSync(resolved)) return resolved
  } catch {
    // Fall back to verified pre-cached LanceDB entrypoint below.
  }
  return cachedLanceEntry
}

beforeEach(() => {
  for (const key of envKeys) savedEnv[key] = process.env[key]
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
  setFederationTimingForTests()
  KiloIndexing.setFleetTimingForTests()
  KiloIndexing.cancelFleetJobs()
  await disposeAllInstances()
  for (const id of createdCollections.splice(0)) {
    await removeCollection(storageRoot, id)
  }
  invalidateVectorDatabaseCache()
  for (const stop of stopServers.splice(0)) stop()
  IndexingWorker.override()
  mock.restore()
  for (const key of envKeys) {
    const v = savedEnv[key]
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }
  for (const task of cleanupTasks.splice(0).reverse()) {
    try {
      await task()
    } catch (err) {
      console.warn("indexing-federation: temp dir cleanup failed", err)
    }
  }
})

const queryVec = Array.from({ length: dimension }, (_, i) => (i === 0 ? 1 : 0))

function unitVec(sim: number): number[] {
  const s = Math.max(-1, Math.min(1, sim))
  const rest = Array.from({ length: dimension - 1 }, (_, i) => (i === 0 ? Math.sqrt(1 - s * s) : 0))
  return [s, ...rest]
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

function dbId(unitDir: string): string {
  return `unit:${computeLanceDBName(unitDir, profile)}`
}

function dbPathOf(lancedbDir: string, unitDir: string): string {
  return path.join(lancedbDir, computeLanceDBName(unitDir, profile))
}

type SeedHit = {
  filePath: string
  score?: number
  codeChunk?: string
  startLine?: number
  endLine?: number
}

async function seedStore(
  lancedbDir: string,
  unitDir: string,
  items: Array<string | SeedHit>,
  opts?: { complete?: boolean; failedFiles?: number },
): Promise<string> {
  const store = new LanceDBVectorStore(unitDir, dimension, lancedbDir, profile)
  await store.initialize()
  if (items.length > 0) {
    await store.upsertPoints(
      items.map((item, i) => {
        const spec: SeedHit = typeof item === "string" ? { filePath: item } : item
        const start = spec.startLine ?? 10 + i * 10
        return {
          id: crypto.randomUUID(),
          vector: unitVec(spec.score ?? 0.8),
          payload: {
            filePath: spec.filePath,
            fileHash: `hash-${spec.filePath}-${i}`,
            codeChunk: spec.codeChunk ?? `export const fixture${i} = ${i}\n`,
            startLine: start,
            endLine: spec.endLine ?? start + 4,
          },
        }
      }),
    )
  }
  if (opts?.failedFiles !== undefined) {
    await store.markIndexingPartial({ failedFiles: opts.failedFiles, message: "partial fixture" })
  } else if (opts?.complete === false) {
    await store.markIndexingIncomplete()
  } else {
    await store.markIndexingComplete()
  }
  await store.close()
  const rels = items.map((item) => (typeof item === "string" ? item : item.filePath))
  await seedCache(unitDir, rels)
  invalidateVectorDatabaseCache()
  return dbPathOf(lancedbDir, unitDir)
}

async function seedCache(unitDir: string, rels: string[]): Promise<void> {
  const cache = new CacheManager(storageRoot, unitDir, profile)
  await cache.initialize()
  for (const rel of rels) cache.updateHash(path.join(unitDir, rel), `hash-${rel}`)
  await cache.flush()
  invalidateVectorDatabaseCache()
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

type LegacyHit = { filePath: string; score?: number; codeChunk?: string }

function fakeWorkers(opts?: {
  syncComplete?: boolean
  legacyHits?: Record<string, LegacyHit[]>
  rescan?: (dir: string) => KiloIndexing.Status | Promise<KiloIndexing.Status>
}) {
  const inits: string[] = []
  const rescans: string[] = []
  const searches: Array<{ dir: string; query: string; prefix?: string }> = []
  const disposes: string[] = []
  const keys = new Map<string, string>()
  IndexingWorker.override((dir, _root, hooks, key) => {
    const unit = path.resolve(dir)
    const timers = new Set<ReturnType<typeof setTimeout>>()
    if (key) keys.set(unit, key)
    const done = st("Complete", `Indexed ${path.basename(unit)}`, 2, 2, 100)
    return {
      async init() {
        inits.push(unit)
        if (opts?.syncComplete) {
          hooks.status(done)
          return done
        }
        const handle = setTimeout(() => {
          timers.delete(handle)
          hooks.status(done)
        }, 5)
        timers.add(handle)
        return st("In Progress", `Scanning ${path.basename(unit)}`, 0, 2, 0)
      },
      async search(query: string, directoryPrefix?: string) {
        searches.push({ dir: unit, query, ...(directoryPrefix !== undefined ? { prefix: directoryPrefix } : {}) })
        const configured = opts?.legacyHits?.[unit] ?? []
        return configured.map((h, i) => ({
          id: `legacy-${unit}-${i}-${h.filePath}`,
          score: h.score ?? 0.99,
          payload: {
            filePath: h.filePath,
            fileHash: `legacy-hash-${i}`,
            codeChunk: h.codeChunk ?? `legacy ${h.filePath}`,
            startLine: 1,
            endLine: 5,
          },
        }))
      },
      async rescan() {
        rescans.push(unit)
        return opts?.rescan ? await opts.rescan(unit) : done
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
    searches,
    disposes,
    keys,
    disposeOf: (dir: string) => disposes.filter((d) => d === path.resolve(dir)).length,
    initsOf: (dir: string) => inits.filter((d) => d === path.resolve(dir)).length,
  }
}

function embedServer(opts?: { vector?: number[]; onRequest?: () => Promise<void> }) {
  let calls = 0
  const inputs: string[][] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/embeddings")) {
        return new Response("not found", { status: 404 })
      }
      if (opts?.onRequest) await opts.onRequest()
      calls += 1
      const raw: unknown = await req.json()
      const input: unknown = raw && typeof raw === "object" && "input" in raw ? raw.input : undefined
      const list = Array.isArray(input)
        ? input.filter((x): x is string => typeof x === "string")
        : typeof input === "string"
          ? [input]
          : []
      inputs.push(list)
      const vec = opts?.vector ?? queryVec
      return Response.json({
        object: "list",
        model: modelId,
        data: list.map((_, index) => ({ object: "embedding", index, embedding: vec })),
        usage: { prompt_tokens: 1, total_tokens: 1 },
      })
    },
  })
  stopServers.push(() => server.stop(true))
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    get calls() {
      return calls
    },
    inputs,
  }
}

async function makeFixture(opts?: {
  folders?: string[]
  files?: string[]
  enabled?: boolean
  fileExtensions?: string[]
  includePaths?: string[]
  provider?: "openai-compatible" | "kilo"
  baseUrl?: string
}) {
  const lanceTmp = await tempDir()
  const lancedbDir = lanceTmp.path
  const baseUrl = opts?.baseUrl ?? "http://127.0.0.1:9"
  const tmp = await tempDir({
    git: true,
    config: {
      plugin: ["@kilocode/kilo-indexing"],
      indexing: {
        enabled: opts?.enabled ?? true,
        provider: opts?.provider ?? provider,
        model: modelId,
        dimension,
        vectorStore: "lancedb",
        lancedb: { directory: lancedbDir },
        "openai-compatible": { baseUrl: `${baseUrl}/v1`, apiKey: "sk-test" },
        ...(opts?.fileExtensions ? { fileExtensions: opts.fileExtensions } : {}),
        ...(opts?.includePaths ? { includePaths: opts.includePaths } : {}),
      },
    },
  })
  const dir = tmp.path
  process.env["KILO_CONFIG_DIR"] = tmp.path
  for (const folder of opts?.folders ?? ["projA", "projA/src", "projB"]) {
    await fs.mkdir(path.join(dir, folder), { recursive: true })
  }
  for (const file of opts?.files ?? ["projA/a.ts", "projA/src/deep.ts", "projB/b.ts", "loose.ts"]) {
    const full = path.join(dir, file)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, `export const value = "${file}"\n`)
  }
  return { tmp, lanceTmp, dir, lancedbDir }
}

async function makeVirtual(opts: {
  dir: string
  includePaths?: string[]
  sourceIds?: string[]
  name?: string
  provider?: Row["provider"]
}): Promise<string> {
  const id = `vcol-${crypto.randomUUID().slice(0, 8)}`
  const now = Date.now()
  await upsertCollection(storageRoot, {
    id,
    name: opts.name ?? id,
    workspacePath: opts.dir,
    kind: "virtual",
    includePaths: opts.includePaths ?? [],
    ...(opts.sourceIds ? { sourceIds: opts.sourceIds } : {}),
    provider: opts.provider ?? provider,
    modelId,
    dimension,
    createdAt: now,
    updatedAt: now,
  })
  createdCollections.push(id)
  invalidateVectorDatabaseCache()
  return id
}

async function mkRow(opts: {
  workspaceDir: string
  workspacePath: string
  lancedbDir: string
  kind?: Row["kind"]
  isWholeWorkspace?: boolean
  inWorkspace?: boolean
  complete?: boolean
  chunkCount?: number
  fileCount?: number
  provider?: Row["provider"]
  modelId?: string
  dimension?: number
  onDisk?: boolean
  includePaths?: string[]
  dbPathOverride?: string
}): Promise<Row> {
  const kind = opts.kind ?? "unit"
  const workspacePath = path.resolve(opts.workspacePath)
  const rowProfile: EmbeddingProfile = {
    provider: opts.provider ?? provider,
    modelId: opts.modelId ?? modelId,
    dimension: opts.dimension ?? dimension,
  }
  const name = computeLanceDBName(workspacePath, rowProfile)
  const dbPath = opts.dbPathOverride ?? path.join(opts.lancedbDir, name)
  if (opts.onDisk !== false) await fs.mkdir(dbPath, { recursive: true })
  return {
    id: `unit:${name}`,
    name,
    kind,
    workspacePath,
    includePaths: opts.includePaths ?? [],
    isWholeWorkspace: opts.isWholeWorkspace ?? (kind === "unit" && workspacePath === path.resolve(opts.workspaceDir)),
    dbName: name,
    dbPath,
    cachePath: path.join(opts.lancedbDir, `${name}.json`),
    provider: rowProfile.provider,
    modelId: rowProfile.modelId,
    dimension: rowProfile.dimension,
    complete: opts.complete ?? true,
    chunkCount: opts.chunkCount ?? 3,
    fileCount: opts.fileCount ?? 1,
    diskBytes: 1024,
    updatedAt: Date.now(),
    watcherMode: "manual",
    inWorkspace: opts.inWorkspace ?? true,
  }
}

function plan(relPath: string, kind: "folder" | "root" = "folder", extra?: Partial<StorePlan>): StorePlan {
  return {
    dbPath: `/tmp/w2b-fake/${kind}-${relPath || "root"}-${extra?.complete ?? true}`,
    unitDir: `/tmp/${relPath}`,
    relPath,
    kind,
    complete: true,
    maxResults: kind === "root" ? 60 : 30,
    profile,
    ...extra,
  }
}

function hit(
  id: string,
  score: number,
  filePath: string,
  extra?: Partial<NonNullable<VectorStoreSearchResult["payload"]>>,
): VectorStoreSearchResult {
  return {
    id,
    score,
    payload: {
      filePath,
      fileHash: `hash-${id}`,
      codeChunk: `chunk ${id}`,
      startLine: 1,
      endLine: 4,
      ...extra,
    },
  }
}

function batch(p: StorePlan, hits: VectorStoreSearchResult[], ok = true): BatchResult {
  return { plan: p, ok, hits }
}

const baseOpts: MergeOptions = { minScore: 0, maxResults: 50 }

function mustFederate(res: StorePlanResult): Extract<StorePlanResult, { mode: "federate" }> {
  if (res.mode !== "federate") throw new Error(`Expected mode "federate", got "${res.mode}"`)
  return res
}

function pathsOf(rows: VectorStoreSearchResult[]): string[] {
  return rows.map((r) => must(r.payload?.filePath, "hit payload.filePath"))
}

function chunksOf(rows: VectorStoreSearchResult[]): string[] {
  return rows.map((r) => must(r.payload?.codeChunk, "hit payload.codeChunk"))
}

function filesOfHits(rows: VectorStoreSearchResult[]): string[] {
  return pathsOf(rows).sort()
}

function mkCol(opts: {
  dir: string
  includePaths?: string[]
  sourceIds?: string[]
  provider?: Row["provider"]
  id?: string
}): ColInput {
  const now = Date.now()
  return {
    id: opts.id ?? `col-${crypto.randomUUID().slice(0, 8)}`,
    name: "test collection",
    workspacePath: opts.dir,
    kind: "virtual",
    includePaths: opts.includePaths ?? [],
    ...(opts.sourceIds ? { sourceIds: opts.sourceIds } : {}),
    provider: opts.provider ?? provider,
    modelId,
    dimension,
    createdAt: now,
    updatedAt: now,
  }
}

async function assertFederatableCandidates(workspaceDir: string, lancedbDir: string): Promise<void> {
  const discovered = await discoverVectorDatabases({
    cacheDirectory: storageRoot,
    lancedbDirectory: lancedbDir,
    workspacePath: workspaceDir,
  })
  const res = mustFederate(
    planStores({
      discovered,
      workspaceDir,
      lancedbDir,
      profile,
      maxResults: 30,
    }),
  )
  expect(res.stores.length).toBeGreaterThan(0)
}

async function setupWholeWorkspace(opts?: { fileExtensions?: string[] }) {
  const server = embedServer()
  const fx = await makeFixture({
    baseUrl: server.baseUrl,
    ...(opts?.fileExtensions ? { fileExtensions: opts.fileExtensions } : {}),
  })
  const dir = fx.dir
  const lancedbDir = fx.lancedbDir
  const projA = path.join(dir, "projA")
  const projB = path.join(dir, "projB")
  const projC = path.join(dir, "projC")
  const projA2 = path.join(dir, "projA2")
  for (const p of [projC, projA2]) await fs.mkdir(p, { recursive: true })

  const rootDbPath = await seedStore(lancedbDir, dir, [
    { filePath: "projA/shared.ts", score: 0.99, codeChunk: "ROOT_PROJ_A_HIGH" },
    { filePath: "projB/b.ts", score: 0.97, codeChunk: "ROOT_PROJ_B" },
    { filePath: "loose/root-only.ts", score: 0.65, codeChunk: "ROOT_LOOSE" },
    { filePath: "projA2/boundary.ts", score: 0.9, codeChunk: "ROOT_PROJ_A2" },
  ])
  const projADbPath = await seedStore(lancedbDir, projA, [
    { filePath: "shared.ts", score: 0.7, codeChunk: "UNIT_PROJ_A_SHARED" },
    { filePath: "src/deep.ts", score: 0.92, codeChunk: "UNIT_PROJ_A_DEEP" },
    { filePath: "notes.md", score: 0.95, codeChunk: "UNIT_PROJ_A_MD" },
  ])
  const projBDbPath = await seedStore(lancedbDir, projB, [
    { filePath: "b.ts", score: 0.85, codeChunk: "UNIT_PROJ_B_B" },
  ])
  const projCDbPath = await seedStore(
    lancedbDir,
    projC,
    [{ filePath: "partial-only.ts", score: 0.91, codeChunk: "PARTIAL_C_HIT" }],
    { failedFiles: 1 },
  )

  invalidateVectorDatabaseCache()
  const fake = fakeWorkers({ syncComplete: true })
  return {
    server,
    fx,
    dir,
    lancedbDir,
    projA,
    projB,
    projC,
    projA2,
    rootDbPath,
    projADbPath,
    projBDbPath,
    projCDbPath,
    fake,
  }
}

describe("indexing-federation", () => {
  describe("A. Pure planning & merge unit tests", () => {
    describe("A.1 mapPrefixToUnit", () => {
      test("mapPrefixToUnit matches directory prefixes only on path boundaries", () => {
        const cases: Array<{
          prefix: string | undefined
          rel: string
          expected: { match: boolean; prefix?: string }
        }> = [
          { prefix: undefined, rel: "", expected: { match: true, prefix: undefined } },
          { prefix: undefined, rel: "projA", expected: { match: true, prefix: undefined } },
          { prefix: "", rel: "projA", expected: { match: true, prefix: undefined } },
          { prefix: ".", rel: "projA", expected: { match: true, prefix: undefined } },
          { prefix: "./", rel: "projA", expected: { match: true, prefix: undefined } },
          { prefix: "projA", rel: "projA", expected: { match: true, prefix: undefined } },
          { prefix: "projA/src", rel: "projA", expected: { match: true, prefix: "src" } },
          { prefix: "./projA/src/", rel: "projA", expected: { match: true, prefix: "src" } },
          { prefix: "proj\\sub\\", rel: "proj", expected: { match: true, prefix: "sub" } },
          { prefix: "projA", rel: "projA/src", expected: { match: true, prefix: undefined } },
          { prefix: "projA", rel: "", expected: { match: true, prefix: "projA" } },
          { prefix: "projB/src", rel: "", expected: { match: true, prefix: "projB/src" } },
          { prefix: "proj", rel: "projA", expected: { match: false } },
          { prefix: "projA", rel: "proj", expected: { match: false } },
          { prefix: "projB", rel: "projA", expected: { match: false } },
          { prefix: "projB", rel: "projA/src", expected: { match: false } },
        ]
        for (const c of cases) {
          const m = mapPrefixToUnit(c.prefix, c.rel)
          expect(m.match).toBe(c.expected.match)
          expect(m.prefix).toBe(c.expected.prefix)
        }
      })
    })

    describe("A.2 planStores", () => {
      test("explicit includePaths invalid raw arrays return empty and never widen", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const folder = must(await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir }))
        const root = must(await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir }))
        const base: PlanStoresOptions = {
          discovered: [folder, root],
          workspaceDir: dir,
          lancedbDir,
          profile,
          maxResults: 10,
        }
        for (const bad of [["."], [".."], ["/abs"], ["./"]]) {
          const res = planStores({ ...base, includePaths: bad })
          expect(res.mode).toBe("empty")
        }
        const partial = planStores({ ...base, includePaths: [".", "projA"] })
        const fedPartial = mustFederate(partial)
        expect(fedPartial.stores.map((s) => s.relPath)).toEqual(["projA"])
        expect(fedPartial.includePaths).toEqual(["projA"])
      })

      test("includePaths [] and undefined mean whole workspace with folders before root", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const root = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })
        const folder = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const base = { discovered: [root, folder], workspaceDir: dir, lancedbDir, profile, maxResults: 10 }

        for (const includePaths of [[], undefined] as Array<string[] | undefined>) {
          const res = mustFederate(planStores({ ...base, includePaths }))
          expect(res.mode).toBe("federate")
          expect(res.stores.map((s) => [s.relPath, s.kind])).toEqual([
            ["projA", "folder"],
            ["", "root"],
          ])
          expect(res.rootIncluded).toBe(true)
          expect(res.includePaths).toBeUndefined()
        }
      })

      test("explicit subset overlap returns overlapping folder units only, never root", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const projA = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const projB = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projB"), lancedbDir })
        const root = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })
        const base = { discovered: [projB, root, projA], workspaceDir: dir, lancedbDir, profile, maxResults: 10 }

        const subset = mustFederate(planStores({ ...base, includePaths: ["projA"] }))
        expect(subset.rootIncluded).toBe(false)
        expect(subset.stores.map((s) => s.relPath)).toEqual(["projA"])
        expect(subset.includePaths).toEqual(["projA"])

        const subOverlap = mustFederate(planStores({ ...base, includePaths: ["projA/src"] }))
        expect(subOverlap.mode).toBe("federate")
        expect(subOverlap.rootIncluded).toBe(false)
        expect(subOverlap.stores.map((s) => s.relPath)).toEqual(["projA"])
        expect(subOverlap.includePaths).toEqual(["projA/src"])
      })

      test("explicit subset with zero DB overlap returns legacy without root stores", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        await fs.mkdir(path.join(dir, "missing-sub"), { recursive: true })
        const projA = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const root = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })
        const res = planStores({
          discovered: [projA, root],
          workspaceDir: dir,
          lancedbDir,
          profile,
          includePaths: ["missing-sub"],
          maxResults: 10,
        })
        expect(res.mode).toBe("legacy")
        expect("stores" in res).toBe(false)
        expect("rootIncluded" in res).toBe(false)
      })

      test("whole-workspace candidate matrix covers legacy, root-only, and folder-only modes", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const emptyRes = planStores({ discovered: [], workspaceDir: dir, lancedbDir, profile, maxResults: 10 })
        expect(emptyRes.mode).toBe("legacy")

        const rootOnly = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })
        const onlyRoot = mustFederate(
          planStores({ discovered: [rootOnly], workspaceDir: dir, lancedbDir, profile, maxResults: 10 }),
        )
        expect(onlyRoot.stores).toHaveLength(1)
        expect(onlyRoot.stores.at(0)?.kind).toBe("root")
        expect(onlyRoot.stores.at(0)?.relPath).toBe("")
        expect(onlyRoot.rootIncluded).toBe(true)

        const folder = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const folderOnly = mustFederate(
          planStores({ discovered: [folder], workspaceDir: dir, lancedbDir, profile, maxResults: 10 }),
        )
        expect(folderOnly.rootIncluded).toBe(false)
        expect(folderOnly.stores.map((s) => s.relPath)).toEqual(["projA"])

        const both = mustFederate(
          planStores({ discovered: [rootOnly, folder], workspaceDir: dir, lancedbDir, profile, maxResults: 10 }),
        )
        expect(both.stores.map((s) => [s.relPath, s.kind])).toEqual([
          ["projA", "folder"],
          ["", "root"],
        ])
        expect(both.rootIncluded).toBe(true)
      })

      test("non-matching directoryPrefix yields federate with empty stores (folder only) or root-only", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const folder = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })

        const noRoot = mustFederate(
          planStores({
            discovered: [folder],
            workspaceDir: dir,
            lancedbDir,
            profile,
            directoryPrefix: "nonmatching/dir",
            maxResults: 10,
          }),
        )
        expect(noRoot.mode).toBe("federate")
        expect(noRoot.stores).toEqual([])
        expect(noRoot.rootIncluded).toBe(false)

        const root = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })
        const withRoot = mustFederate(
          planStores({
            discovered: [folder, root],
            workspaceDir: dir,
            lancedbDir,
            profile,
            directoryPrefix: "nonmatching/dir",
            maxResults: 10,
          }),
        )
        expect(withRoot.stores).toHaveLength(1)
        expect(withRoot.stores.at(0)?.relPath).toBe("")
        expect(withRoot.stores.at(0)?.kind).toBe("root")
        expect(withRoot.stores.at(0)?.mappedPrefix).toBe("nonmatching/dir")
        expect(withRoot.rootIncluded).toBe(true)
      })

      test("exclusion filters drop wrong profile, external, non-unit kinds, missing-on-disk, and outside-lancedbDir rows", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const outsideTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const good = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })

        const wrongProvider = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "badProv"),
          lancedbDir,
          provider: "openai",
        })
        const wrongModel = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "badModel"),
          lancedbDir,
          modelId: "other-model",
        })
        const wrongDim = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "badDim"),
          lancedbDir,
          dimension: 16,
        })
        const externalDir = path.join(outsideTmp.path, "extUnit")
        await fs.mkdir(externalDir, { recursive: true })
        const external = await mkRow({
          workspaceDir: dir,
          workspacePath: externalDir,
          lancedbDir,
          inWorkspace: false,
          isWholeWorkspace: false,
        })
        const virt = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "virtRow"),
          lancedbDir,
          kind: "virtual",
          isWholeWorkspace: false,
          dbPathOverride: path.join(lancedbDir, "virt-db"),
        })
        const phys = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "physRow"),
          lancedbDir,
          kind: "physical",
          isWholeWorkspace: false,
          dbPathOverride: path.join(lancedbDir, "phys-db"),
        })
        const offDisk = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "offDisk"),
          lancedbDir,
          onDisk: false,
        })
        const roguePath = path.join(outsideTmp.path, "rogue.lance")
        const outsideLance = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "rogueUnit"),
          lancedbDir,
          dbPathOverride: roguePath,
        })
        expect(existsSync(roguePath)).toBe(true)
        expect(existsSync(must(offDisk.dbPath))).toBe(false)
        expect(existsSync(must(virt.dbPath))).toBe(true)
        expect(existsSync(must(phys.dbPath))).toBe(true)

        const res = mustFederate(
          planStores({
            discovered: [wrongProvider, wrongModel, wrongDim, external, virt, phys, offDisk, outsideLance, good],
            workspaceDir: dir,
            lancedbDir,
            profile,
            maxResults: 10,
          }),
        )
        expect(res.stores.map((s) => s.relPath)).toEqual(["projA"])
        expect(res.rootIncluded).toBe(false)
      })

      test("symlink escape workspacePaths outside real workspace root are excluded", async () => {
        const tmp = await tempDir()
        const outsideTmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const realEscape = path.join(outsideTmp.path, "real-escape")
        await fs.mkdir(realEscape, { recursive: true })
        await fs.symlink(outsideTmp.path, path.join(dir, "escape-link"))
        await fs.symlink(realEscape, path.join(dir, "direct-link"))

        const good = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const nestedEscape = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "escape-link", "real-escape"),
          lancedbDir,
        })
        const directEscape = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(dir, "direct-link"),
          lancedbDir,
        })
        expect(nestedEscape.workspacePath.startsWith(dir)).toBe(true)
        expect(existsSync(must(nestedEscape.dbPath))).toBe(true)
        expect(existsSync(must(directEscape.dbPath))).toBe(true)

        const res = mustFederate(
          planStores({
            discovered: [nestedEscape, directEscape, good],
            workspaceDir: dir,
            lancedbDir,
            profile,
            maxResults: 10,
          }),
        )
        expect(res.stores.map((s) => s.relPath)).toEqual(["projA"])
      })

      test("directoryPrefix boundary matches projA but never sibling projA2", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const projA = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const projA2 = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA2"), lancedbDir })
        const root = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })

        const res = mustFederate(
          planStores({
            discovered: [projA2, projA, root],
            workspaceDir: dir,
            lancedbDir,
            profile,
            directoryPrefix: "projA",
            maxResults: 10,
          }),
        )
        expect(res.stores.map((s) => s.relPath)).toEqual(["projA", ""])
        const folderPlan = must(res.stores.at(0))
        expect(folderPlan.kind).toBe("folder")
        expect(folderPlan.mappedPrefix).toBeUndefined()
        const rootPlan = must(res.stores.at(1))
        expect(rootPlan.kind).toBe("root")
        expect(rootPlan.mappedPrefix).toBe("projA")
        expect(res.stores.every((s) => s.relPath !== "projA2")).toBe(true)
      })

      test("overfetch maxResults formulas and StorePlan profile fields are exact", async () => {
        const tmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const folder = await mkRow({ workspaceDir: dir, workspacePath: path.join(dir, "projA"), lancedbDir })
        const root = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })

        for (const [maxResults, expectedFolder, expectedRoot] of [
          [1, 30, 60],
          [10, 30, 60],
          [80, 120, 200],
          [100, 120, 200],
        ] as const) {
          const res = mustFederate(
            planStores({
              discovered: [root, folder],
              workspaceDir: dir,
              lancedbDir,
              profile,
              maxResults,
            }),
          )
          const fp = res.stores.find((s) => s.kind === "folder")
          const rp = res.stores.find((s) => s.kind === "root")
          expect(must(fp, "folder plan").maxResults).toBe(expectedFolder)
          expect(must(rp, "root plan").maxResults).toBe(expectedRoot)
          for (const s of res.stores) {
            expect(s.profile).toEqual(profile)
          }
        }
      })
    })

    describe("A.3 planMembers", () => {
      async function setupMemberRows() {
        const tmp = await tempDir()
        const outsideTmp = await tempDir()
        const lanceTmp = await tempDir()
        const dir = tmp.path
        const lancedbDir = lanceTmp.path
        const projADir = path.join(dir, "projA")
        const projBDir = path.join(dir, "projB")
        const projCDir = path.join(dir, "projC")
        const projADirRow = await mkRow({ workspaceDir: dir, workspacePath: projADir, lancedbDir })
        const projBRow = await mkRow({ workspaceDir: dir, workspacePath: projBDir, lancedbDir })
        const projCRow = await mkRow({ workspaceDir: dir, workspacePath: projCDir, lancedbDir })
        const projASrcRow = await mkRow({ workspaceDir: dir, workspacePath: path.join(projADir, "src"), lancedbDir })
        const rootRow = await mkRow({ workspaceDir: dir, workspacePath: dir, lancedbDir })
        const extDir = path.join(outsideTmp.path, "extFolder")
        await fs.mkdir(extDir, { recursive: true })
        const externalRow = await mkRow({
          workspaceDir: dir,
          workspacePath: extDir,
          lancedbDir,
          inWorkspace: false,
          isWholeWorkspace: false,
        })
        const wrongDimRow = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(projCDir, "dim16"),
          lancedbDir,
          dimension: 16,
        })
        const missingRow = await mkRow({
          workspaceDir: dir,
          workspacePath: path.join(projCDir, "missing"),
          lancedbDir,
          onDisk: false,
        })
        const physRow: Row = {
          ...(await mkRow({
            workspaceDir: dir,
            workspacePath: path.join(dir, "physFolder"),
            lancedbDir,
            dbPathOverride: path.join(lancedbDir, "phys-extra"),
          })),
          id: "phys-extra-row",
          kind: "physical",
        }
        const discovered = [
          projADirRow,
          projBRow,
          projCRow,
          projASrcRow,
          rootRow,
          externalRow,
          wrongDimRow,
          missingRow,
          physRow,
        ]
        return {
          dir,
          lancedbDir,
          projADir,
          projBDir,
          projCDir,
          rootDir: dir,
          projBRow,
          externalRow,
          wrongDimRow,
          missingRow,
          discovered,
        }
      }

      test("sourceIds take precedence over includePaths and never include projA or root", async () => {
        const s = await setupMemberRows()
        const col = mkCol({ dir: s.dir, sourceIds: [dbId(s.projBDir)], includePaths: ["projA"] })
        const res = planMembers({ col, discovered: s.discovered, workspaceDir: s.dir, lancedbDir: s.lancedbDir })
        expect(res.rows.map((r) => r.workspacePath)).toEqual([s.projBDir])
      })

      test("root unit in sourceIds is excluded while folder member survives", async () => {
        const s = await setupMemberRows()
        const col = mkCol({ dir: s.dir, sourceIds: [dbId(s.rootDir), dbId(s.projADir)], includePaths: [] })
        const res = planMembers({ col, discovered: s.discovered, workspaceDir: s.dir, lancedbDir: s.lancedbDir })
        expect(res.rows.map((r) => r.workspacePath)).toEqual([s.projADir])
        expect(res.rows.every((r) => !r.isWholeWorkspace)).toBe(true)
      })

      test("wrong-profile, external, virtual-kind, and non-on-disk rows are excluded from sourceIds", async () => {
        const s = await setupMemberRows()
        const col = mkCol({
          dir: s.dir,
          sourceIds: [
            s.wrongDimRow.id,
            s.externalRow.id,
            s.missingRow.id,
            "phys-extra-row",
            dbId(s.rootDir),
            dbId(s.projCDir),
          ],
          includePaths: ["projA"],
        })
        const res = planMembers({ col, discovered: s.discovered, workspaceDir: s.dir, lancedbDir: s.lancedbDir })
        expect(res.rows.map((r) => r.workspacePath)).toEqual([s.projCDir])
        expect(existsSync(must(s.missingRow.dbPath))).toBe(false)
      })

      test("deduplicates by canonical dir and sorts by relPath localeCompare", async () => {
        const s = await setupMemberRows()
        const col = mkCol({
          dir: s.dir,
          sourceIds: [dbId(s.projBDir), dbId(s.projADir), dbId(s.projBDir)],
          includePaths: [],
        })
        const res = planMembers({ col, discovered: s.discovered, workspaceDir: s.dir, lancedbDir: s.lancedbDir })
        expect(res.rows.map((r) => path.relative(s.dir, r.workspacePath))).toEqual(["projA", "projB"])
      })

      test("empty sourceIds falls back to exact includePaths rows without descendant fan-out", async () => {
        const s = await setupMemberRows()
        const two = planMembers({
          col: mkCol({ dir: s.dir, sourceIds: [], includePaths: ["projB", "projA"] }),
          discovered: s.discovered,
          workspaceDir: s.dir,
          lancedbDir: s.lancedbDir,
        })
        expect(two.rows.map((r) => path.relative(s.dir, r.workspacePath))).toEqual(["projA", "projB"])

        const one = planMembers({
          col: mkCol({ dir: s.dir, sourceIds: [], includePaths: ["projA"] }),
          discovered: s.discovered,
          workspaceDir: s.dir,
          lancedbDir: s.lancedbDir,
        })
        expect(one.rows.map((r) => path.relative(s.dir, r.workspacePath))).toEqual(["projA"])

        const none = planMembers({
          col: mkCol({ dir: s.dir, sourceIds: [], includePaths: ["does-not-exist"] }),
          discovered: s.discovered,
          workspaceDir: s.dir,
          lancedbDir: s.lancedbDir,
        })
        expect(none.rows).toEqual([])
      })

      test("sourceIds [] and includePaths [] yield empty rows and never include root monolith", async () => {
        const s = await setupMemberRows()
        const res = planMembers({
          col: mkCol({ dir: s.dir, sourceIds: [], includePaths: [] }),
          discovered: s.discovered,
          workspaceDir: s.dir,
          lancedbDir: s.lancedbDir,
        })
        expect(res.rows).toEqual([])
      })
    })

    describe("A.4 mergeHits", () => {
      test("codeChunk participates in dedupe key while identical four-key dedupes by score", () => {
        const differentChunks = mergeHits(
          [
            batch(plan("projA"), [
              hit("same-id", 0.7, "a.ts", { startLine: 10, endLine: 14, codeChunk: "const A = 1" }),
            ]),
            batch(plan("projA"), [
              hit("same-id", 0.8, "a.ts", { startLine: 10, endLine: 14, codeChunk: "const B = 2" }),
            ]),
          ],
          baseOpts,
        )
        expect(differentChunks).toHaveLength(2)
        expect(new Set(chunksOf(differentChunks))).toEqual(new Set(["const A = 1", "const B = 2"]))

        const sameKey = mergeHits(
          [
            batch(plan("projA"), [hit("low-id", 0.7, "a.ts", { startLine: 10, endLine: 14, codeChunk: "same" })]),
            batch(plan("projA"), [hit("high-id", 0.9, "a.ts", { startLine: 10, endLine: 14, codeChunk: "same" })]),
          ],
          baseOpts,
        )
        expect(sameKey).toHaveLength(1)
        expect(sameKey.at(0)?.score).toBe(0.9)
        expect(sameKey.at(0)?.id).toBe("high-id")
      })

      test("higher score wins regardless of complete flag and top-K ranks root vs folder and folder vs folder", () => {
        const partialHigher = mergeHits(
          [
            batch(plan("projA", "folder", { complete: false }), [hit("p", 0.85, "a.ts", { codeChunk: "k" })]),
            batch(plan("projA", "folder", { complete: true }), [hit("c", 0.8, "a.ts", { codeChunk: "k" })]),
          ],
          baseOpts,
        )
        expect(partialHigher.map((h) => h.score)).toEqual([0.85])

        const completeHigher = mergeHits(
          [
            batch(plan("projA", "folder", { complete: false }), [hit("p", 0.6, "a.ts", { codeChunk: "k" })]),
            batch(plan("projA", "folder", { complete: true }), [hit("c", 0.75, "a.ts", { codeChunk: "k" })]),
          ],
          baseOpts,
        )
        expect(completeHigher.map((h) => h.score)).toEqual([0.75])

        const rootWins = mergeHits(
          [batch(plan("", "root"), [hit("r", 0.95, "loose/r.ts")]), batch(plan("projA"), [hit("f", 0.85, "a.ts")])],
          { ...baseOpts, maxResults: 1 },
        )
        expect(pathsOf(rootWins)).toEqual(["loose/r.ts"])

        const folderWins = mergeHits(
          [batch(plan("", "root"), [hit("r", 0.8, "loose/r.ts")]), batch(plan("projA"), [hit("f", 0.9, "a.ts")])],
          { ...baseOpts, maxResults: 1 },
        )
        expect(pathsOf(folderWins)).toEqual(["projA/a.ts"])

        const folderVsFolder = mergeHits(
          [batch(plan("projA"), [hit("fa", 0.6, "a.ts")]), batch(plan("projB"), [hit("fb", 0.75, "b.ts")])],
          { ...baseOpts, maxResults: 1 },
        )
        expect(pathsOf(folderVsFolder)).toEqual(["projB/b.ts"])
      })

      test("complete breaks exact score ties in either batch order and equal complete preserves insertion seq", () => {
        const partialBatch = batch(plan("projA", "folder", { complete: false }), [
          hit("partial", 0.8, "a.ts", { codeChunk: "same" }),
        ])
        const completeBatch = batch(plan("projA", "folder", { complete: true }), [
          hit("complete", 0.8, "a.ts", { codeChunk: "same" }),
        ])
        expect(mergeHits([partialBatch, completeBatch], baseOpts).map((h) => h.id)).toEqual(["complete"])
        expect(mergeHits([completeBatch, partialBatch], baseOpts).map((h) => h.id)).toEqual(["complete"])

        const b1 = batch(plan("projA"), [hit("first", 0.8, "a.ts", { codeChunk: "tie" })])
        const b2 = batch(plan("projA"), [hit("second", 0.8, "a.ts", { codeChunk: "tie" })])
        expect(mergeHits([b1, b2], baseOpts).map((h) => h.id)).toEqual(["first"])
        expect(mergeHits([b2, b1], baseOpts).map((h) => h.id)).toEqual(["second"])
      })

      test("root covered-prefix filtering runs before dedupe and top-K with boundary matching", () => {
        const rootHits = [
          hit("rootProjA", 0.95, "projA/shared.ts"),
          hit("rootLoose", 0.6, "loose/r.ts"),
          hit("rootBoundary", 0.88, "projA-2/x.ts"),
          hit("rootSibling", 0.85, "projB/y.ts"),
        ]
        const coveredEmpty = mergeHits([batch(plan("projA"), []), batch(plan("", "root"), rootHits)], baseOpts)
        expect(pathsOf(coveredEmpty)).toEqual(["projA-2/x.ts", "projB/y.ts", "loose/r.ts"])

        const withFolderHit = mergeHits(
          [
            batch(plan("projA"), [hit("fa", 0.7, "a.ts", { codeChunk: "FOLDER_A_CHUNK" })]),
            batch(plan("", "root"), [
              ...rootHits,
              hit("rootSameFile", 0.99, "projA/a.ts", { codeChunk: "ROOT_A_DIFFERENT_CHUNK" }),
            ]),
          ],
          baseOpts,
        )
        expect(pathsOf(withFolderHit)).not.toContain("projA/shared.ts")
        const projAItem = must(withFolderHit.find((r) => r.payload?.filePath === "projA/a.ts"))
        expect(projAItem.score).toBeCloseTo(0.7, 10)
        expect(projAItem.payload?.codeChunk).toBe("FOLDER_A_CHUNK")

        const uncovered = mergeHits([batch(plan("projA"), [], false), batch(plan("", "root"), rootHits)], baseOpts)
        expect(pathsOf(uncovered)).toContain("projA/shared.ts")

        const partialFolder = mergeHits(
          [
            batch(plan("projA", "folder", { complete: false }), [
              hit("partial", 0.7, "a.ts", { codeChunk: "PARTIAL" }),
            ]),
            batch(plan("", "root"), [hit("rootShared", 0.95, "projA/shared.ts")]),
          ],
          baseOpts,
        )
        expect(pathsOf(partialFolder)).toContain("projA/shared.ts")
        expect(pathsOf(partialFolder)).toContain("projA/a.ts")

        const mixed = mergeHits(
          [
            batch(plan("projA"), [], true),
            batch(plan("projC"), [], false),
            batch(plan("", "root"), [
              hit("pa", 0.99, "projA/x.ts"),
              hit("paExact", 0.97, "projA"),
              hit("pc", 0.98, "projC/y.ts"),
              hit("lz", 0.5, "loose/z.ts"),
            ]),
          ],
          baseOpts,
        )
        expect(pathsOf(mixed)).toEqual(["projC/y.ts", "loose/z.ts"])

        const topKAfterDrop = mergeHits(
          [
            batch(plan("projA"), [hit("f1", 0.75, "only.ts")]),
            batch(plan("", "root"), [
              hit("r1", 0.99, "projA/r1.ts"),
              hit("r2", 0.98, "projA/r2.ts"),
              hit("la", 0.8, "loose/a.ts"),
              hit("lb", 0.7, "loose/b.ts"),
            ]),
          ],
          { ...baseOpts, maxResults: 2 },
        )
        expect(pathsOf(topKAfterDrop)).toEqual(["loose/a.ts", "projA/only.ts"])
      })

      test("minScore - 1e-6 post-filter tolerance and minScore zero inclusion", () => {
        const res = mergeHits(
          [
            batch(plan("projA"), [
              hit("edgeKeep", 0.4 - 0.5e-6, "keep.ts"),
              hit("tooLow", 0.4 - 5e-6, "drop.ts"),
              hit("exact", 0.4, "exact.ts"),
            ]),
          ],
          { ...baseOpts, minScore: 0.4 },
        )
        expect(new Set(pathsOf(res))).toEqual(new Set(["projA/keep.ts", "projA/exact.ts"]))

        const zero = mergeHits([batch(plan("projA"), [hit("zero", 0, "z.ts")])], baseOpts)
        expect(pathsOf(zero)).toEqual(["projA/z.ts"])
      })

      test("re-prefixes unit and root paths, normalizes separators, and drops escapes or non-string paths", () => {
        const folderRes = mergeHits(
          [
            batch(plan("projA"), [
              hit("1", 0.8, "sub/a.ts"),
              hit("2", 0.8, ".\\sub\\b.ts"),
              hit("3", 0.8, "./c.ts"),
              hit("4", 0.8, "../sibling.ts"),
              hit("esc", 0.8, "../../escape.ts"),
            ]),
          ],
          baseOpts,
        )
        expect(new Set(pathsOf(folderRes))).toEqual(
          new Set(["projA/sub/a.ts", "projA/sub/b.ts", "projA/c.ts", "sibling.ts"]),
        )

        const rootRes = mergeHits(
          [
            batch(plan("", "root"), [
              hit("r1", 0.8, "root.ts"),
              hit("r2", 0.8, "./r2.ts"),
              hit("e1", 0.8, "../escape.ts"),
              hit("e2", 0.8, "/abs.ts"),
              hit("p1", 0.8, "/tmp/abs2.ts"),
            ]),
          ],
          baseOpts,
        )
        expect(pathsOf(rootRes).sort()).toEqual(["r2.ts", "root.ts"])

        const noPayloadFolder: VectorStoreSearchResult[] = [
          { id: "nopayload", score: 0.5 },
          { id: "nullpayload", score: 0.5, payload: null },
        ]
        const droppedFolder = mergeHits([batch(plan("projA"), noPayloadFolder)], baseOpts)
        expect(droppedFolder).toEqual([])
        const invalidRootPaths: VectorStoreSearchResult[] = [
          ...noPayloadFolder,
          { id: "emptystr", score: 0.5, payload: { filePath: "", codeChunk: "x", startLine: 1, endLine: 2 } },
          { id: "dotpath", score: 0.5, payload: { filePath: ".", codeChunk: "x", startLine: 1, endLine: 2 } },
          { id: "dotslash", score: 0.5, payload: { filePath: "./", codeChunk: "x", startLine: 1, endLine: 2 } },
        ]
        const droppedRoot = mergeHits([batch(plan("", "root"), invalidRootPaths)], baseOpts)
        expect(droppedRoot).toEqual([])

        for (const p of [...pathsOf(folderRes), ...pathsOf(rootRes)]) {
          expect(path.posix.isAbsolute(p)).toBe(false)
          expect(p.split("/").includes("..")).toBe(false)
        }
      })

      test("includePaths containment uses path boundaries on both unit and root hits", () => {
        const res = mergeHits(
          [
            batch(plan("projA"), [hit("a", 0.8, "a.ts")]),
            batch(plan("projA2"), [hit("x", 0.8, "x.ts")]),
            batch(plan("projB"), [hit("y", 0.8, "y.ts")]),
            batch(plan("", "root"), []),
          ],
          { ...baseOpts, includePaths: ["projA"] },
        )
        expect(pathsOf(res)).toEqual(["projA/a.ts"])

        const rootOnlyFilter = mergeHits(
          [
            batch(plan("", "root"), [
              hit("orphan", 0.8, "projA/root-orphan.ts"),
              hit("exactDir", 0.7, "projA"),
              hit("sibling", 0.9, "projA-2/root.ts"),
              hit("other", 0.95, "projB/root.ts"),
            ]),
          ],
          { ...baseOpts, includePaths: ["projA"] },
        )
        expect(new Set(pathsOf(rootOnlyFilter))).toEqual(new Set(["projA/root-orphan.ts", "projA"]))
      })

      test("directoryPrefix containment uses path boundaries after cleanPrefix normalization", () => {
        for (const directoryPrefix of ["projA/src", "./projA/src/"]) {
          const folderRes = mergeHits(
            [batch(plan("projA"), [hit("a", 0.8, "src/a.ts"), hit("b", 0.9, "src2/b.ts"), hit("c", 0.95, "c.ts")])],
            { ...baseOpts, directoryPrefix },
          )
          expect(pathsOf(folderRes)).toEqual(["projA/src/a.ts"])

          const rootRes = mergeHits(
            [batch(plan("", "root"), [hit("r1", 0.9, "projA/src/root.ts"), hit("r2", 0.95, "projA/src2/root.ts")])],
            { ...baseOpts, directoryPrefix },
          )
          expect(pathsOf(rootRes)).toEqual(["projA/src/root.ts"])
        }
      })

      test("file extension filter matches lowercase extensions case-insensitively and defaults to all when undefined", () => {
        const res = mergeHits(
          [
            batch(plan("projA"), [
              hit("a", 0.8, "a.ts"),
              hit("b", 0.8, "b.tsx"),
              hit("c", 0.8, "c.md"),
              hit("d", 0.8, "d.json"),
              hit("e", 0.8, "README"),
              hit("f", 0.8, "UPPER.TS"),
            ]),
          ],
          { ...baseOpts, fileExtensions: [".ts", ".tsx"] },
        )
        expect(new Set(pathsOf(res))).toEqual(new Set(["projA/a.ts", "projA/b.tsx", "projA/UPPER.TS"]))

        const allExts = mergeHits([batch(plan("projA"), [hit("c", 0.8, "c.md"), hit("d", 0.8, "d.json")])], {
          ...baseOpts,
          fileExtensions: undefined,
        })
        expect(new Set(pathsOf(allExts))).toEqual(new Set(["projA/c.md", "projA/d.json"]))
      })

      test("sorts by score descending with seq tie-break, slices maxResults, and is storeOrder deterministic", async () => {
        const sorted = mergeHits(
          [
            batch(plan("projA"), [
              hit("s1", 0.5, "1.ts"),
              hit("s2", 0.95, "2.ts"),
              hit("s3", 0.8, "3.ts"),
              hit("s4", 0.8, "4.ts"),
            ]),
          ],
          { ...baseOpts, maxResults: 3 },
        )
        expect(sorted.map((h) => h.id)).toEqual(["s2", "s3", "s4"])

        const stores = [plan("slow"), plan("fast")]
        const out = await searchStores(
          "q",
          { stores, minScore: 0, maxResults: 10 },
          {
            embed: async () => queryVec,
            searchVector: async (input) => {
              if (input.dbPath === stores.at(0)?.dbPath) {
                await Bun.sleep(25)
                return [hit("slow-hit", 0.8, "s.ts")]
              }
              return [hit("fast-hit", 0.8, "f.ts")]
            },
          },
        )
        expect(pathsOf(out)).toEqual(["slow/s.ts", "fast/f.ts"])
      })
    })

    describe("A.5 searchStores", () => {
      test("embed is called exactly once for many stores and never for empty stores or empty vectors", async () => {
        const stores = Array.from({ length: 5 }, (_, i) => plan(`u${i}`))
        let embedCalls = 0
        let svCalls = 0
        const deps = {
          embed: async () => {
            embedCalls += 1
            return queryVec
          },
          searchVector: async () => {
            svCalls += 1
            return []
          },
        }

        const res = await searchStores("q", { stores, minScore: 0, maxResults: 10 }, deps)
        expect(res).toEqual([])
        expect(embedCalls).toBe(1)
        expect(svCalls).toBe(5)

        embedCalls = 0
        svCalls = 0
        const empty = await searchStores("q", { stores: [], minScore: 0, maxResults: 10 }, deps)
        expect(empty).toEqual([])
        expect(embedCalls).toBe(0)
        expect(svCalls).toBe(0)

        let undefEmbeds = 0
        const undefRes = await searchStores(
          "q",
          { stores, minScore: 0, maxResults: 10 },
          {
            embed: async () => {
              undefEmbeds += 1
              return undefined
            },
            searchVector: async () => {
              svCalls += 1
              return []
            },
          },
        )
        expect(undefRes).toEqual([])
        expect(undefEmbeds).toBe(1)
        expect(svCalls).toBe(0)

        let emptyEmbeds = 0
        const emptyVecRes = await searchStores(
          "q",
          { stores, minScore: 0, maxResults: 10 },
          {
            embed: async () => {
              emptyEmbeds += 1
              return []
            },
            searchVector: async () => {
              svCalls += 1
              return []
            },
          },
        )
        expect(emptyVecRes).toEqual([])
        expect(emptyEmbeds).toBe(1)
        expect(svCalls).toBe(0)
      })

      test("concurrency pool defaults to 4, respects opts.concurrency clamping, and forwards timeoutMs", async () => {
        const runPool = async (count: number, concurrency?: number) => {
          let active = 0
          let peak = 0
          let embedCalls = 0
          await searchStores(
            "q",
            {
              stores: Array.from({ length: count }, (_, i) => plan(`u${i}`)),
              minScore: 0,
              maxResults: 10,
              ...(concurrency !== undefined ? { concurrency } : {}),
            },
            {
              embed: async () => {
                embedCalls += 1
                return queryVec
              },
              searchVector: async () => {
                active += 1
                peak = Math.max(peak, active)
                await Bun.sleep(25)
                active -= 1
                return []
              },
            },
          )
          return { peak, embedCalls }
        }

        const def = await runPool(12)
        expect(def.embedCalls).toBe(1)
        expect(def.peak).toBe(4)
        expect((await runPool(6, 2)).peak).toBe(2)
        expect((await runPool(1)).peak).toBe(1)

        setFederationTimingForTests(120)
        const seenTimeouts: Array<number | undefined> = []
        const capture = async (optsTimeout?: number) => {
          await searchStores(
            "q",
            {
              stores: [plan("one")],
              minScore: 0,
              maxResults: 10,
              ...(optsTimeout !== undefined ? { timeoutMs: optsTimeout } : {}),
            },
            {
              embed: async () => queryVec,
              searchVector: async (_input, opts) => {
                seenTimeouts.push(opts?.timeoutMs)
                return []
              },
            },
          )
        }
        await capture(250)
        await capture(undefined)
        setFederationTimingForTests()
        await capture(undefined)
        expect(seenTimeouts).toEqual([250, 120, 6000])
      })

      test("outer race timer handles hung RPCs, root fallback covers only failed/timed-out folders, and no unhandled rejections", async () => {
        setFederationTimingForTests(120)
        const unhandled: unknown[] = []
        const onUn = (reason: unknown) => {
          unhandled.push(reason)
        }
        process.on("unhandledRejection", onUn)
        try {
          const A = plan("projA")
          const B = plan("projB")
          const C = plan("projC")
          const R = plan("", "root")
          const t0 = performance.now()
          const res = await searchStores(
            "q",
            { stores: [A, B, C, R], minScore: 0.2, maxResults: 10 },
            {
              embed: async () => queryVec,
              searchVector: (input) => {
                if (input.dbPath === A.dbPath) return new Promise<VectorStoreSearchResult[]>(() => {})
                if (input.dbPath === B.dbPath) {
                  return Bun.sleep(15).then(() => [hit("hb", 0.8, "b.ts")])
                }
                if (input.dbPath === C.dbPath) {
                  return new Promise<VectorStoreSearchResult[]>((_, reject) => {
                    setTimeout(() => reject(new Error("late failure")), 250)
                  })
                }
                return Promise.resolve([
                  hit("r1", 0.99, "projA/from-root.ts"),
                  hit("r2", 0.95, "projB/b-from-root.ts"),
                  hit("r3", 0.5, "loose/keep.ts"),
                ])
              },
            },
          )
          const elapsed = performance.now() - t0
          expect(elapsed).toBeGreaterThanOrEqual(100)
          expect(elapsed).toBeLessThan(1500)
          expect(filesOfHits(res)).toEqual(["loose/keep.ts", "projA/from-root.ts", "projB/b.ts"].sort())
          expect(pathsOf(res)).toContain("projA/from-root.ts")
          expect(pathsOf(res)).toContain("projB/b.ts")
          expect(pathsOf(res)).not.toContain("projB/b-from-root.ts")
          expect(pathsOf(res)).toContain("loose/keep.ts")
          await Bun.sleep(300)
          expect(unhandled).toEqual([])

          const D = plan("projD")
          const emptyOk = await searchStores(
            "q",
            { stores: [D, R], minScore: 0.2, maxResults: 10 },
            {
              embed: async () => queryVec,
              searchVector: (input) => {
                if (input.dbPath === D.dbPath) return Promise.resolve([])
                return Promise.resolve([hit("rd", 0.9, "projD/root-while-d-ok.ts"), hit("rl", 0.4, "loose/l.ts")])
              },
            },
          )
          expect(pathsOf(emptyOk)).toEqual(["loose/l.ts"])

          const fastRejectStart = performance.now()
          const failPlan = plan("failFast")
          const healthyPlan = plan("healthyFast")
          const fastRes = await searchStores(
            "q",
            { stores: [failPlan, healthyPlan], minScore: 0, maxResults: 10 },
            {
              embed: async () => queryVec,
              searchVector: (input) => {
                if (input.dbPath === failPlan.dbPath) return Promise.reject(new Error("lance boom"))
                return Promise.resolve([hit("ok", 0.7, "ok.ts")])
              },
            },
          )
          expect(performance.now() - fastRejectStart).toBeLessThan(2000)
          expect(pathsOf(fastRes)).toEqual(["healthyFast/ok.ts"])
          expect(unhandled).toEqual([])
        } finally {
          process.off("unhandledRejection", onUn)
        }
      })

      test("SearchVectorInput fields, score pad, plan.maxResults overfetch, minScore floor, and main-thread tolerance", async () => {
        setFederationTimingForTests()
        const s1 = plan("projA", "folder", { mappedPrefix: "src", maxResults: 37, complete: false })
        const s2 = plan("", "root", { maxResults: 83 })
        const captured: Array<{ input: SearchVectorInput; timeoutMs: number | undefined }> = []
        await searchStores(
          "q",
          { stores: [s1, s2], minScore: 0.4, maxResults: 10 },
          {
            embed: async () => queryVec,
            searchVector: async (input, opts) => {
              captured.push({ input, timeoutMs: opts?.timeoutMs })
              return []
            },
          },
        )
        expect(captured).toHaveLength(2)
        const first = must(captured.at(0))
        const c1 = first.input
        expect(c1.dbPath).toBe(s1.dbPath)
        expect(c1.allowPartial).toBe(true)
        expect(c1.expectedProfile).toEqual({
          provider: profile.provider,
          modelId: profile.modelId,
          dimension: profile.dimension,
        })
        expect(c1.minScore).toBeCloseTo(0.4 - 1e-4, 10)
        expect(c1.maxResults).toBe(37)
        expect(c1.directoryPrefix).toBe("src")
        expect(c1.queryVector).toEqual(queryVec)
        expect(first.timeoutMs).toBe(6000)

        const c2 = must(captured.at(1)).input
        expect(c2.dbPath).toBe(s2.dbPath)
        expect(c2.maxResults).toBe(83)
        expect(c2.directoryPrefix).toBeUndefined()

        const minFloorInputs: number[] = []
        await searchStores(
          "q",
          { stores: [s1], minScore: 0.00005, maxResults: 10 },
          {
            embed: async () => queryVec,
            searchVector: async (input) => {
              minFloorInputs.push(input.minScore)
              return [hit("keepTiny", 0.4 - 0.5e-6, "tiny.ts")]
            },
          },
        )
        expect(minFloorInputs).toEqual([0])

        const epsOut = await searchStores(
          "q",
          { stores: [s1], minScore: 0.4, maxResults: 10 },
          {
            embed: async () => queryVec,
            searchVector: async () => [hit("edge", 0.4 - 0.5e-6, "edge.ts"), hit("below", 0.4 - 5e-6, "below.ts")],
          },
        )
        expect(pathsOf(epsOut)).toEqual(["projA/edge.ts"])
      })
    })
  })

  describe("B. Non-collection KiloIndexing.search integration", () => {
    test("B.1 whole-workspace federated search across folders + partial store + root monolith", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const openSpy = spyOn(LanceDBVectorStore.prototype, "openExisting")
      const mainSearchSpy = spyOn(LanceDBVectorStore.prototype, "search")

      const results = await provideTestInstance({ directory: s.dir, fn: () => KiloIndexing.search("needle") })

      expect(s.server.calls).toBe(1)
      expect(s.server.inputs[0]).toEqual(["needle"])
      expect(svSpy.mock.calls).toHaveLength(4)
      expect(svSpy.mock.calls.map((c) => c[0].dbPath).sort()).toEqual(
        [s.projADbPath, s.projBDbPath, s.projCDbPath, s.rootDbPath].sort(),
      )
      for (const c of svSpy.mock.calls) {
        expect(c[0].allowPartial).toBe(true)
        expect(c[0].expectedProfile).toEqual({ provider, modelId, dimension })
      }
      expect(openSpy.mock.calls).toHaveLength(0)
      expect(mainSearchSpy.mock.calls).toHaveLength(0)
      expect(s.fake.inits).toEqual([])
      expect(s.fake.searches).toEqual([])

      const files = pathsOf(results)
      expect(files).toContain("projC/partial-only.ts")
      const partialHit = must(results.find((r) => r.payload?.filePath === "projC/partial-only.ts"))
      expect(partialHit.payload?.codeChunk).toBe("PARTIAL_C_HIT")
      expect(files).toContain("projA/shared.ts")
      expect(files).toContain("projA/src/deep.ts")
      expect(files).toContain("projB/b.ts")
      expect(files).not.toContain("shared.ts")
      expect(files).not.toContain("deep.ts")
      expect(files).toContain("loose/root-only.ts")
      expect(files).toContain("projA2/boundary.ts")
      expect(chunksOf(results)).not.toContain("ROOT_PROJ_A_HIGH")
      expect(chunksOf(results)).not.toContain("ROOT_PROJ_B")
      const shared = must(results.find((r) => r.payload?.filePath === "projA/shared.ts"))
      expect(shared.payload?.codeChunk).toBe("UNIT_PROJ_A_SHARED")
      expect(shared.score).toBeCloseTo(0.7, 4)
      expect(results.every((r, i) => i === 0 || must(results.at(i - 1)).score >= r.score - 1e-6)).toBe(true)
      expect(results.length).toBeGreaterThan(5)
      for (const r of results) {
        expect(Object.keys(r).sort()).toEqual(["id", "payload", "score"])
      }
    })

    test("B.2 directoryPrefix maps to unit-relative prefix for folders and workspace prefix for root", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", "projA/src"),
      })

      expect(pathsOf(results)).toEqual(["projA/src/deep.ts"])
      expect(results.every((r) => (r.payload?.filePath ?? "").startsWith("projA/src/"))).toBe(true)
      expect(svSpy.mock.calls.map((c) => c[0].dbPath).sort()).toEqual([s.projADbPath, s.rootDbPath].sort())
      const projACall = must(svSpy.mock.calls.find((c) => c[0].dbPath === s.projADbPath))
      expect(projACall[0].directoryPrefix).toBe("src")
      const rootCall = must(svSpy.mock.calls.find((c) => c[0].dbPath === s.rootDbPath))
      expect(rootCall[0].directoryPrefix).toBe("projA/src")
      expect(s.fake.inits).toEqual([])
    })

    test("B.2 non-matching directoryPrefix with root on disk queries only root and never boots units", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", "no-such-folder"),
      })
      expect(results).toEqual([])
      expect(svSpy.mock.calls).toHaveLength(1)
      expect(svSpy.mock.calls.at(0)?.[0].dbPath).toBe(s.rootDbPath)
      expect(s.fake.inits).toEqual([])
      expect(s.fake.searches).toEqual([])
    })

    test("B.2 fileExtensions config filters federated results by extension", async () => {
      const s = await setupWholeWorkspace({ fileExtensions: [".ts"] })
      const results = await provideTestInstance({ directory: s.dir, fn: () => KiloIndexing.search("needle") })
      expect(results.length).toBeGreaterThan(0)
      expect(results.every((r) => (r.payload?.filePath ?? "").endsWith(".ts"))).toBe(true)
      expect(pathsOf(results)).toContain("projA/shared.ts")
      expect(pathsOf(results)).not.toContain("notes.md")
      expect(pathsOf(results)).not.toContain("projA/notes.md")
      expect(s.fake.inits).toEqual([])
    })

    test("B.3 hung real searchVector RPC on one folder surfaces root fallback within timeout", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const lancedbDir = fx.lancedbDir
      const projA = path.join(dir, "projA")
      const rootDbPath = await seedStore(lancedbDir, dir, [
        { filePath: "projA/from-root.ts", score: 0.95, codeChunk: "ROOT_A_FALLBACK" },
        { filePath: "loose/r.ts", score: 0.8, codeChunk: "ROOT_LOOSE_R" },
      ])
      const projADbPath = await seedStore(lancedbDir, projA, [
        { filePath: "a.ts", score: 0.9, codeChunk: "UNIT_A_HUNG" },
      ])
      invalidateVectorDatabaseCache()
      const fake = fakeWorkers()
      setFederationTimingForTests(250)

      const orig = IndexingWorker.searchVector.bind(IndexingWorker)
      const svSpy = spyOn(IndexingWorker, "searchVector").mockImplementation(async (input, opts) => {
        if (input.dbPath === projADbPath) return new Promise<VectorStoreSearchResult[]>(() => {})
        return orig(input, opts)
      })

      const t0 = performance.now()
      const results = await provideTestInstance({ directory: dir, fn: () => KiloIndexing.search("needle") })
      const elapsed = performance.now() - t0

      expect(elapsed).toBeGreaterThanOrEqual(200)
      expect(elapsed).toBeLessThan(2000)
      expect(pathsOf(results)).toContain("projA/from-root.ts")
      expect(pathsOf(results)).toContain("loose/r.ts")
      expect(chunksOf(results)).not.toContain("UNIT_A_HUNG")
      expect(fake.inits).toEqual([])
      expect(server.calls).toBe(1)
      expect(svSpy.mock.calls.map((c) => c[0].dbPath).sort()).toEqual([projADbPath, rootDbPath].sort())
    })

    test("B.4.1 explicit includePaths subset queries only overlapping folder DB and never root", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { includePaths: ["projA"] }),
      })
      expect(svSpy.mock.calls.map((c) => c[0].dbPath)).toEqual([s.projADbPath])
      expect(results.length).toBeGreaterThan(0)
      expect(results.every((r) => (r.payload?.filePath ?? "").startsWith("projA/"))).toBe(true)
      expect(pathsOf(results)).toContain("projA/src/deep.ts")
      expect(pathsOf(results)).not.toContain("projB/b.ts")
      expect(pathsOf(results)).not.toContain("loose/root-only.ts")
      expect(s.server.calls).toBe(1)
      expect(s.fake.inits).toEqual([])
      expect(s.fake.searches).toEqual([])
    })

    test("B.4.2 explicit includePaths subset composes with directoryPrefix", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", "projA/src", undefined, { includePaths: ["projA"] }),
      })
      expect(results.length).toBeGreaterThan(0)
      expect(pathsOf(results)).toContain("projA/src/deep.ts")
      expect(results.every((r) => (r.payload?.filePath ?? "").startsWith("projA/src/"))).toBe(true)
      const call = must(svSpy.mock.calls.find((c) => c[0].dbPath === s.projADbPath))
      expect(call[0].directoryPrefix).toBe("src")
      expect(svSpy.mock.calls.every((c) => c[0].dbPath === s.projADbPath)).toBe(true)
    })

    test("B.4.3 subset directoryPrefix outside selected includePaths yields empty without embed or RPC", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", "projA/src", undefined, { includePaths: ["projB"] }),
      })
      expect(results).toEqual([])
      expect(s.server.calls).toBe(0)
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(s.fake.inits).toEqual([])
    })

    test("B.4.4 explicit subset with 0 DB overlap falls back to legacy non-root unit only", async () => {
      const s = await setupWholeWorkspace()
      const existingNoDb = path.join(s.dir, "existingNoDb")
      await fs.mkdir(existingNoDb, { recursive: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const mainSearchSpy = spyOn(LanceDBVectorStore.prototype, "search")

      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { includePaths: ["existingNoDb"] }),
      })
      expect(s.fake.inits).not.toContain(path.resolve(s.dir))
      expect(s.fake.inits).toContain(existingNoDb)
      expect(s.fake.searches.length).toBeGreaterThan(0)
      expect(s.fake.searches.every((x) => x.dir === existingNoDb)).toBe(true)
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(mainSearchSpy.mock.calls).toHaveLength(0)
      expect(s.server.calls).toBe(0)
      expect(chunksOf(results).every((c) => !c.startsWith("ROOT_"))).toBe(true)
    })

    test("B.4.5 explicit subset naming missing folder returns [] and never boots root", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { includePaths: ["does-not-exist-sub"] }),
      })
      expect(results).toEqual([])
      expect(s.fake.inits).toEqual([])
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(s.server.calls).toBe(0)
    })

    test("B.4.6 invalid raw includePaths arrays return [] without embed, RPC, or unit boots", async () => {
      const s = await setupWholeWorkspace()
      const svSpy = spyOn(IndexingWorker, "searchVector")
      await provideTestInstance({
        directory: s.dir,
        fn: async () => {
          for (const bad of [["."], [".."], ["/abs"], ["./"]]) {
            const results = await KiloIndexing.search("needle", undefined, undefined, { includePaths: bad })
            expect(results).toEqual([])
          }
        },
      })
      expect(s.server.calls).toBe(0)
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(s.fake.inits).toEqual([])
    })

    test("B.4.7 explicit includePaths [] means whole workspace and federates", async () => {
      const s = await setupWholeWorkspace()
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { includePaths: [] }),
      })
      expect(pathsOf(results)).toContain("projA/src/deep.ts")
      expect(pathsOf(results)).toContain("loose/root-only.ts")
      expect(s.server.calls).toBe(1)
      expect(s.fake.inits).toEqual([])
    })

    test("B.4.8 no root monolith plus non-overlapping directoryPrefix returns [] with zero embeds", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const projA = path.join(fx.dir, "projA")
      await seedStore(fx.lancedbDir, projA, [{ filePath: "a.ts", score: 0.9 }])
      invalidateVectorDatabaseCache()
      const fake = fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      const results = await provideTestInstance({
        directory: fx.dir,
        fn: () => KiloIndexing.search("needle", "projB"),
      })
      expect(results).toEqual([])
      expect(server.calls).toBe(0)
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(fake.inits).toEqual([])
    })

    test("B.5.1 override.enabled === false skips federation and legacy returns []", async () => {
      const s = await setupWholeWorkspace()
      await assertFederatableCandidates(s.dir, s.lancedbDir)
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const results = await provideTestInstance({
        directory: s.dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { enabled: false }),
      })
      expect(results).toEqual([])
      expect(s.server.calls).toBe(0)
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(s.fake.inits).toEqual([])
    })

    test("B.5.2 vectorStore qdrant override uses legacy unit search, never worker searchVector or HTTP embed", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      await seedStore(fx.lancedbDir, dir, [{ filePath: "legacy-root.ts", score: 0.9 }])
      await seedStore(fx.lancedbDir, path.join(dir, "projA"), [{ filePath: "a.ts", score: 0.9 }])
      invalidateVectorDatabaseCache()
      await assertFederatableCandidates(dir, fx.lancedbDir)
      const fake = fakeWorkers({
        syncComplete: true,
        legacyHits: {
          [path.resolve(dir)]: [{ filePath: "legacy-root.ts", score: 0.99, codeChunk: "LEGACY_QDRANT_SENTINEL" }],
        },
      })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      const results = await provideTestInstance({
        directory: dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { vectorStore: "qdrant", enabled: true }),
      })
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(server.calls).toBe(0)
      expect(fake.searches.length).toBeGreaterThan(0)
      expect(results.some((r) => (r.payload?.filePath ?? "").endsWith("legacy-root.ts"))).toBe(true)
      expect(results.some((r) => r.payload?.codeChunk === "LEGACY_QDRANT_SENTINEL")).toBe(true)
    })

    test("B.5.3 workspace indexing.enabled false blocks federation unless override.enabled true opts in", async () => {
      const server = embedServer()
      const fx = await makeFixture({ enabled: false, baseUrl: server.baseUrl })
      const projA = path.join(fx.dir, "projA")
      await seedStore(fx.lancedbDir, projA, [{ filePath: "a.ts", score: 0.9, codeChunk: "PROJ_A_ENABLED_HIT" }])
      invalidateVectorDatabaseCache()
      await assertFederatableCandidates(fx.dir, fx.lancedbDir)
      const fake = fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      await provideTestInstance({
        directory: fx.dir,
        fn: async () => {
          const disabled = await KiloIndexing.search("needle")
          expect(disabled).toEqual([])
          expect(server.calls).toBe(0)
          expect(svSpy.mock.calls).toHaveLength(0)
          expect(fake.inits).toEqual([])

          const optedIn = await KiloIndexing.search("needle", undefined, undefined, {
            enabled: true,
            includePaths: ["projA"],
          })
          expect(optedIn.length).toBeGreaterThan(0)
          expect(pathsOf(optedIn)).toContain("projA/a.ts")
          expect(svSpy.mock.calls.length).toBeGreaterThan(0)
          expect(svSpy.mock.calls.every((c) => c[0].dbPath === dbPathOf(fx.lancedbDir, projA))).toBe(true)
          expect(server.calls).toBe(1)
          expect(fake.inits).toEqual([])
        },
      })
    })

    test("B.5.4 embedder provider kilo override skips federation even with on-disk candidates", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      await seedStore(fx.lancedbDir, path.join(fx.dir, "projA"), [{ filePath: "a.ts", score: 0.9 }])
      invalidateVectorDatabaseCache()
      await assertFederatableCandidates(fx.dir, fx.lancedbDir)
      fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const mainSearchSpy = spyOn(LanceDBVectorStore.prototype, "search")

      const results = await provideTestInstance({
        directory: fx.dir,
        fn: () =>
          KiloIndexing.search("needle", undefined, undefined, {
            provider: "kilo",
            enabled: true,
            includePaths: ["projA"],
          }),
      })
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(server.calls).toBe(0)
      expect(mainSearchSpy.mock.calls).toHaveLength(0)
      expect(results).toEqual([])
    })
  })

  describe("C. Virtual collectionId integration", () => {
    test("C.1 sourceIds precedence over includePaths, member-only hits, re-prefixed paths, no main-thread store open", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const lancedbDir = fx.lancedbDir
      const projADir = path.join(dir, "projA")
      const projBDir = path.join(dir, "projB")
      await seedStore(lancedbDir, projADir, [{ filePath: "a.ts", score: 0.9 }])
      const projBDbPath = await seedStore(lancedbDir, projBDir, [{ filePath: "b.ts", score: 0.85 }])
      await seedStore(lancedbDir, dir, [
        { filePath: "root-only.ts", score: 0.99 },
        { filePath: "projA/root-in-a.ts", score: 0.95 },
      ])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, sourceIds: [dbId(projBDir)], includePaths: ["projA"] })
      const fake = fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")
      const openSpy = spyOn(LanceDBVectorStore.prototype, "openExisting")
      const mainSearchSpy = spyOn(LanceDBVectorStore.prototype, "search")

      const results = await provideTestInstance({
        directory: dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { collectionId: colId }),
      })
      expect(results.length).toBeGreaterThan(0)
      expect(results.every((r) => (r.payload?.filePath ?? "").startsWith("projB/"))).toBe(true)
      expect(pathsOf(results)).toContain("projB/b.ts")
      expect(pathsOf(results).some((p) => p.startsWith("projA/"))).toBe(false)
      expect(pathsOf(results)).not.toContain("root-only.ts")
      expect(svSpy.mock.calls.map((c) => c[0].dbPath)).toEqual([projBDbPath])
      expect(server.calls).toBe(1)
      expect(fake.inits).toEqual([])
      expect(openSpy.mock.calls).toHaveLength(0)
      expect(mainSearchSpy.mock.calls).toHaveLength(0)
    })

    test("C.2 directoryPrefix maps within member units and non-matching prefix skips embed and RPC", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projADir = path.join(dir, "projA")
      const projADbPath = await seedStore(fx.lancedbDir, projADir, [
        { filePath: "src/deep.ts", score: 0.9 },
        { filePath: "shared.ts", score: 0.8 },
      ])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, sourceIds: [dbId(projADir)], includePaths: [] })
      const fake = fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const inside = await KiloIndexing.search("needle", "projA/src", undefined, { collectionId: colId })
          expect(pathsOf(inside)).toEqual(["projA/src/deep.ts"])
          const call = must(svSpy.mock.calls.find((c) => c[0].dbPath === projADbPath))
          expect(call[0].directoryPrefix).toBe("src")
          expect(server.calls).toBe(1)

          const embedBefore = server.calls
          const svBefore = svSpy.mock.calls.length
          const outside = await KiloIndexing.search("needle", "projB", undefined, { collectionId: colId })
          expect(outside).toEqual([])
          expect(server.calls).toBe(embedBefore)
          expect(svSpy.mock.calls.length).toBe(svBefore)
          expect(fake.inits).toEqual([])
        },
      })
    })

    test("C.3 zero-member, root-only sourceIds, and unknown collectionId never widen to root or embed", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      await seedStore(fx.lancedbDir, dir, [
        { filePath: "r1.ts", score: 0.99 },
        { filePath: "r2.ts", score: 0.98 },
        { filePath: "projA/r3.ts", score: 0.97 },
        { filePath: "r4.ts", score: 0.96 },
        { filePath: "r5.ts", score: 0.95 },
      ])
      await seedStore(fx.lancedbDir, path.join(dir, "projA"), [{ filePath: "a.ts", score: 0.9 }])
      invalidateVectorDatabaseCache()
      const colZero = await makeVirtual({ dir, includePaths: [], sourceIds: [] })
      const colRootOnly = await makeVirtual({ dir, includePaths: [], sourceIds: [dbId(dir)] })
      const fake = fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          for (const collectionId of [colZero, colRootOnly, "vcol-unknown-missing"]) {
            const results = await KiloIndexing.search("needle", undefined, undefined, { collectionId })
            expect(results).toEqual([])
          }
        },
      })
      expect(server.calls).toBe(0)
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(fake.inits).toEqual([])
      expect(fake.searches).toEqual([])
    })

    test("C.4 partial member DBs searched with allowPartial true and collection profile expectedProfile", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projCDir = path.join(dir, "projC")
      await fs.mkdir(projCDir, { recursive: true })
      const projCDbPath = await seedStore(
        fx.lancedbDir,
        projCDir,
        [{ filePath: "partial-only.ts", score: 0.91, codeChunk: "PARTIAL_C_HIT" }],
        { failedFiles: 1 },
      )
      await seedStore(fx.lancedbDir, dir, [{ filePath: "root-hit.ts", score: 0.99 }])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, sourceIds: [dbId(projCDir)], includePaths: [] })
      const fake = fakeWorkers({ syncComplete: true })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      const results = await provideTestInstance({
        directory: dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { collectionId: colId }),
      })
      expect(pathsOf(results)).toContain("projC/partial-only.ts")
      expect(results.length).toBeGreaterThan(0)
      expect(results.every((r) => r.payload?.filePath !== undefined && r.payload.filePath.startsWith("projC/"))).toBe(
        true,
      )
      expect(svSpy.mock.calls.length).toBeGreaterThan(0)
      expect(svSpy.mock.calls.every((c) => c[0].dbPath === projCDbPath)).toBe(true)
      for (const c of svSpy.mock.calls) {
        expect(c[0].allowPartial).toBe(true)
        expect(c[0].expectedProfile).toEqual({ provider, modelId, dimension })
      }
      expect(server.calls).toBe(1)
      expect(fake.inits).toEqual([])
    })

    test("C.5 current aggregates member statuses only, never root status, and boots nothing with readOnly", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const lancedbDir = fx.lancedbDir
      const projADir = path.join(dir, "projA")
      const projBDir = path.join(dir, "projB")
      const projD2Dir = path.join(dir, "projD2")
      await fs.mkdir(projD2Dir, { recursive: true })
      await seedStore(
        lancedbDir,
        dir,
        Array.from({ length: 10 }, (_, i) => ({ filePath: `root-${i}.ts`, score: 0.9 })),
      )
      await seedStore(lancedbDir, projADir, [{ filePath: "a.ts", score: 0.9 }])
      await seedStore(lancedbDir, projBDir, [{ filePath: "b.ts", score: 0.8 }], { failedFiles: 1 })
      await seedStore(lancedbDir, projD2Dir, [{ filePath: "d.ts", score: 0.85 }])
      invalidateVectorDatabaseCache()

      const colComplete = await makeVirtual({ dir, sourceIds: [dbId(projADir)] })
      const colBothComplete = await makeVirtual({ dir, sourceIds: [dbId(projADir), dbId(projD2Dir)] })
      const colMixed = await makeVirtual({ dir, sourceIds: [dbId(projADir), dbId(projBDir)] })
      const colZero = await makeVirtual({ dir, includePaths: [], sourceIds: [dbId(dir)] })
      const colEmpty = await makeVirtual({ dir, sourceIds: [], includePaths: [] })
      const fake = fakeWorkers()

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const oneComplete = await KiloIndexing.current(undefined, { collectionId: colComplete }, { readOnly: true })
          expect(oneComplete.state).toBe("Complete")
          expect(oneComplete.percent).toBe(100)

          const bothComplete = await KiloIndexing.current(
            undefined,
            { collectionId: colBothComplete },
            { readOnly: true },
          )
          expect(bothComplete.state).toBe("Complete")
          expect(bothComplete.percent).toBe(100)

          const mixed = await KiloIndexing.current(undefined, { collectionId: colMixed }, { readOnly: true })
          expect(mixed.state).toBe("Standby")

          const zero = await KiloIndexing.current(undefined, { collectionId: colZero }, { readOnly: true })
          expect(zero.state).toBe("Disabled")
          const empty = await KiloIndexing.current(undefined, { collectionId: colEmpty }, { readOnly: true })
          expect(empty.state).toBe("Disabled")

          const missing = await KiloIndexing.current(undefined, { collectionId: "vcol-nope" }, { readOnly: true })
          expect(missing.state).toBe("Disabled")
          expect(missing.message).toBe("Collection not found.")
          expect(fake.inits).toEqual([])
        },
      })
    })

    test("C.6 rescan enqueues non-blocking non-root member folders only and never enables root fallback", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projADir = path.join(dir, "projA")
      const projBDir = path.join(dir, "projB")
      await seedStore(fx.lancedbDir, dir, [{ filePath: "root-only.ts", score: 0.9 }])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, includePaths: ["projA", "projB"], sourceIds: [] })
      const fake = fakeWorkers()

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          const tWall = Date.now()
          const t0 = performance.now()
          const s = await KiloIndexing.rescan(undefined, { collectionId: colId })
          expect(performance.now() - t0).toBeLessThan(2000)
          expect(s.state).toBe("In Progress")
          expect(s.processedFiles).toBe(0)
          expect(s.totalFiles).toBe(0)
          expect(s.percent).toBe(0)
          expect(s.message).toBe("Queued rescan for 2 folders.")

          const jobs = KiloIndexing.listFleetJobs()
          expect(jobs).toHaveLength(1)
          const candidates = jobs.filter((j) => j.action === "rescan" && j.startedAt >= tWall - 1000)
          expect(candidates).toHaveLength(1)
          const job = must(jobs.at(0))
          expect(job.totalFolders).toBe(2)
          expect(job.includeRootFallback).toBe(false)
          expect(job.rootFallbackState).toBeUndefined()
          expect(job.priorityPaths).toEqual(["projA", "projB"])
          expect(job.active.length).toBeGreaterThanOrEqual(1)
          expect(job.active.length).toBeLessThanOrEqual(2)
          expect(job.active.every((a) => a.relPath === "projA" || a.relPath === "projB")).toBe(true)
          expect(job.active.every((a) => a.relPath.length > 0)).toBe(true)
          expect(job.active.map((a) => a.relPath)).toEqual(["projA"])

          const doneJob = await waitJob(job.id)
          expect(doneJob.state).toBe("completed")
          expect(doneJob.errors).toEqual([])
          expect(doneJob.totalFolders).toBe(2)

          const touched = [...new Set([...fake.inits, ...fake.rescans])].sort()
          expect(touched).toHaveLength(2)
          expect(touched).toEqual([projADir, projBDir].sort())
          expect(fake.inits).not.toContain(path.resolve(dir))
          expect(fake.rescans).not.toContain(path.resolve(dir))

          const listed = await KiloIndexing.listDatabases()
          const rootRow = listed.databases.find(
            (d) => path.resolve(d.workspacePath) === path.resolve(dir) && d.kind === "unit",
          )
          expect(rootRow).toBeDefined()
          expect(rootRow?.workerLoaded).toBe(false)
        },
      })
    })

    test("C.7 rescan with zero non-root targets or unknown collection does not enqueue or boot root", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projBDir = path.join(dir, "projB")
      await seedStore(fx.lancedbDir, dir, [{ filePath: "root-only.ts", score: 0.9 }])
      invalidateVectorDatabaseCache()
      const colEmpty = await makeVirtual({ dir, includePaths: [], sourceIds: [] })
      const colRootOnly = await makeVirtual({ dir, includePaths: [], sourceIds: [dbId(dir)] })
      const colSubOnly = await makeVirtual({ dir, includePaths: ["projB"], sourceIds: [] })
      const fake = fakeWorkers()

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          await KiloIndexing.setConsent(true)
          const beforeCount = KiloIndexing.listFleetJobs().length
          expect(beforeCount).toBe(0)

          const empty = await KiloIndexing.rescan(undefined, { collectionId: colEmpty })
          expect(empty.state).toBe("Disabled")
          expect(empty.message).toBe("No workspace folders found to rescan for this collection.")
          expect(KiloIndexing.listFleetJobs()).toHaveLength(beforeCount)
          expect(fake.inits).toEqual([])
          expect(fake.rescans).toEqual([])

          const rootOnly = await KiloIndexing.rescan(undefined, { collectionId: colRootOnly })
          expect(rootOnly.state).toBe("Disabled")
          expect(rootOnly.message).toBe("No workspace folders found to rescan for this collection.")
          expect(KiloIndexing.listFleetJobs()).toHaveLength(beforeCount)
          expect(fake.inits).toEqual([])

          const missing = await KiloIndexing.rescan(undefined, { collectionId: "vcol-missing" })
          expect(missing.state).toBe("Disabled")
          expect(missing.message).toBe("Collection not found.")
          expect(KiloIndexing.listFleetJobs()).toHaveLength(beforeCount)
          expect(fake.inits).toEqual([])
          expect(fake.rescans).toEqual([])

          const subOnly = await KiloIndexing.rescan(undefined, { collectionId: colSubOnly })
          expect(subOnly.state).toBe("In Progress")
          expect(subOnly.message).toBe("Queued rescan for 1 folders.")
          expect(KiloIndexing.listFleetJobs()).toHaveLength(beforeCount + 1)
          const subJob = must(KiloIndexing.listFleetJobs().at(0))
          expect(subJob.totalFolders).toBe(1)
          expect(subJob.priorityPaths).toEqual(["projB"])
          expect(subJob.includeRootFallback).toBe(false)
          const doneSub = await waitJob(subJob.id)
          expect(doneSub.state).toBe("completed")
          expect(doneSub.errors).toEqual([])
          const touched = [...new Set([...fake.inits, ...fake.rescans])]
          expect(touched).toEqual([projBDir])
          expect(fake.inits).not.toContain(path.resolve(dir))
        },
      })
    })

    test("C.8 available sums member chunkCount and dbPath on disk only, never root chunks or unit boots", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const lancedbDir = fx.lancedbDir
      const projADir = path.join(dir, "projA")
      const emptyDir = path.join(dir, "projBEmpty")
      await fs.mkdir(emptyDir, { recursive: true })
      await seedStore(lancedbDir, dir, [
        { filePath: "r1.ts" },
        { filePath: "r2.ts" },
        { filePath: "r3.ts" },
        { filePath: "r4.ts" },
        { filePath: "r5.ts" },
      ])
      await seedStore(lancedbDir, projADir, ["a.ts", "c.ts"])
      await seedStore(lancedbDir, emptyDir, [])
      invalidateVectorDatabaseCache()

      const colNonEmpty = await makeVirtual({ dir, sourceIds: [dbId(projADir)] })
      const colEmptyMember = await makeVirtual({ dir, sourceIds: [dbId(emptyDir)] })
      const colMixed = await makeVirtual({ dir, sourceIds: [dbId(emptyDir), dbId(projADir)] })
      const colZero = await makeVirtual({ dir, includePaths: [], sourceIds: [] })
      const colRootOnly = await makeVirtual({ dir, sourceIds: [dbId(dir)] })
      const fake = fakeWorkers()

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const allCols = await readCollections(storageRoot)
          const emptyColRow = must(allCols.find((c) => c.id === colEmptyMember))
          const discovered = await discoverVectorDatabases({
            cacheDirectory: storageRoot,
            lancedbDirectory: lancedbDir,
            workspacePath: dir,
          })
          const emptyMembers = planMembers({ col: emptyColRow, discovered, workspaceDir: dir, lancedbDir })
          expect(emptyMembers.rows).toHaveLength(1)
          expect(emptyMembers.rows.at(0)?.chunkCount).toBe(0)
          expect(existsSync(must(emptyMembers.rows.at(0)?.dbPath))).toBe(true)

          expect(await KiloIndexing.available(undefined, { collectionId: colNonEmpty })).toBe(true)
          expect(await KiloIndexing.available(undefined, { collectionId: colEmptyMember })).toBe(false)
          expect(await KiloIndexing.available(undefined, { collectionId: colMixed })).toBe(true)
          expect(await KiloIndexing.available(undefined, { collectionId: colZero })).toBe(false)
          expect(await KiloIndexing.available(undefined, { collectionId: colRootOnly })).toBe(false)
          expect(await KiloIndexing.available(undefined, { collectionId: "vcol-absent" })).toBe(false)
          expect(fake.inits).toEqual([])
          expect(fake.searches).toEqual([])
        },
      })
    })

    test("C.9.1 non-federated qdrant virtual override falls back readOnly without booting or searching root, control federates", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projADir = path.join(dir, "projA")
      await seedStore(fx.lancedbDir, projADir, [{ filePath: "a.ts", score: 0.9, codeChunk: "VIRTUAL_PROJ_A_CHUNK" }])
      await seedStore(fx.lancedbDir, dir, [{ filePath: "root-only.ts", score: 0.99 }])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, includePaths: ["projA"], sourceIds: [] })
      const fake = fakeWorkers()
      const svSpy = spyOn(IndexingWorker, "searchVector")

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const results = await KiloIndexing.search("needle", undefined, undefined, {
            collectionId: colId,
            vectorStore: "qdrant",
          })
          expect(results).toEqual([])
          expect(svSpy.mock.calls).toHaveLength(0)
          expect(fake.inits).toEqual([])
          expect(server.calls).toBe(0)

          const control = await KiloIndexing.search("needle", undefined, undefined, { collectionId: colId })
          expect(control.length).toBeGreaterThan(0)
          expect(pathsOf(control)).toContain("projA/a.ts")
          expect(server.calls).toBe(1)
          expect(fake.inits).toEqual([])
        },
      })
    })

    test("C.9.2 kilo provider virtual collection falls back readOnly without booting units or calling Kilo network", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projADir = path.join(dir, "projA")
      await seedStore(fx.lancedbDir, projADir, [{ filePath: "a.ts", score: 0.9 }])
      await seedStore(fx.lancedbDir, dir, [{ filePath: "root-only.ts", score: 0.99 }])
      invalidateVectorDatabaseCache()
      const colKilo = await makeVirtual({ dir, includePaths: ["projA"], sourceIds: [], provider: "kilo" })
      const fake = fakeWorkers()
      const svSpy = spyOn(IndexingWorker, "searchVector")

      const results = await provideTestInstance({
        directory: dir,
        fn: () => KiloIndexing.search("needle", undefined, undefined, { collectionId: colKilo }),
      })
      expect(results).toEqual([])
      expect(svSpy.mock.calls).toHaveLength(0)
      expect(fake.inits).toEqual([])
      expect(server.calls).toBe(0)
    })

    test("C.9.3 override.enabled false on virtual collection skips federation and never boots root across methods", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const projADir = path.join(dir, "projA")
      await seedStore(fx.lancedbDir, projADir, [{ filePath: "a.ts", score: 0.9 }])
      await seedStore(fx.lancedbDir, dir, [{ filePath: "root-only.ts", score: 0.99 }])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, includePaths: ["projA"], sourceIds: [] })
      const fake = fakeWorkers()
      const svSpy = spyOn(IndexingWorker, "searchVector")

      await provideTestInstance({
        directory: dir,
        fn: async () => {
          const results = await KiloIndexing.search("needle", undefined, undefined, {
            collectionId: colId,
            enabled: false,
          })
          expect(results).toEqual([])
          expect(svSpy.mock.calls).toHaveLength(0)
          expect(fake.inits).not.toContain(path.resolve(dir))

          const cur = await KiloIndexing.current(undefined, { collectionId: colId, enabled: false })
          expect(cur.state).toBe("Disabled")
          expect(fake.inits).not.toContain(path.resolve(dir))

          const av = await KiloIndexing.available(undefined, { collectionId: colId, enabled: false })
          expect(av).toBe(false)
          expect(fake.inits).not.toContain(path.resolve(dir))

          const rs = await KiloIndexing.rescan(undefined, { collectionId: colId, enabled: false })
          expect(rs.state).toBe("Disabled")
          expect(fake.inits).not.toContain(path.resolve(dir))
          expect(fake.rescans).not.toContain(path.resolve(dir))
          expect(svSpy.mock.calls).toHaveLength(0)
        },
      })
      expect(fake.inits).toEqual([])
    })

    test("C.10 non-empty sourceIds take precedence over disjoint includePaths across current/available/search/rescan", async () => {
      const server = embedServer()
      const fx = await makeFixture({ baseUrl: server.baseUrl })
      const dir = fx.dir
      const lancedbDir = fx.lancedbDir
      const projADir = path.join(dir, "projA")
      const projBDir = path.join(dir, "projB")
      await seedStore(lancedbDir, projADir, [{ filePath: "a.ts", score: 0.95, codeChunk: "NONMEMBER_A_STORE" }])
      const projBDbPath = await seedStore(lancedbDir, projBDir, [
        { filePath: "b.ts", score: 0.85, codeChunk: "MEMBER_B_STORE" },
      ])
      invalidateVectorDatabaseCache()
      const colId = await makeVirtual({ dir, sourceIds: [dbId(projBDir)], includePaths: ["projA"] })
      const fake = fakeWorkers({
        legacyHits: {
          [path.resolve(projADir)]: [{ filePath: "a.ts", score: 0.99, codeChunk: "NONMEMBER_A_LEGACY" }],
          [path.resolve(projBDir)]: [{ filePath: "b.ts", score: 0.88, codeChunk: "MEMBER_B_LEGACY" }],
        },
      })
      const svSpy = spyOn(IndexingWorker, "searchVector")

      try {
        await provideTestInstance({
          directory: dir,
          fn: async () => {
            await KiloIndexing.setConsent(true)

            const cur = await KiloIndexing.current(undefined, { collectionId: colId }, { readOnly: true })
            expect(cur.state).toBe("Complete")
            expect(cur.percent).toBe(100)
            expect(fake.inits).toEqual([])

            expect(await KiloIndexing.available(undefined, { collectionId: colId })).toBe(true)
            expect(fake.inits).toEqual([])

            const fed = await KiloIndexing.search("needle", undefined, undefined, { collectionId: colId })
            expect(fed.length).toBeGreaterThan(0)
            expect(pathsOf(fed)).toContain("projB/b.ts")
            expect(pathsOf(fed).some((p) => p.startsWith("projA/"))).toBe(false)
            expect(svSpy.mock.calls.length).toBeGreaterThan(0)
            expect(svSpy.mock.calls.map((c) => c[0].dbPath)).toEqual([projBDbPath])
            expect(server.calls).toBe(1)
            expect(fake.searches).toEqual([])

            // Boot legacy units for BOTH projA and projB so non-federated readOnly search fallback can
            // distinguish member-only memberRels from a widened list that would include live projA too.
            const bootScope = { includePaths: ["projA", "projB"], enabled: true, provider, model: modelId, dimension }
            await poll(async () => {
              const s = await KiloIndexing.current(undefined, bootScope)
              return s.state === "Complete" ? s : undefined
            }, "projA and projB legacy units did not both reach Complete")
            expect(fake.inits).toContain(projADir)
            expect(fake.inits).toContain(projBDir)

            fake.searches.splice(0)
            const legacy = await KiloIndexing.search("needle", undefined, undefined, {
              collectionId: colId,
              vectorStore: "qdrant",
            })
            expect(pathsOf(legacy)).toEqual(["projB/b.ts"])
            expect(fake.searches.map((s) => s.dir)).toEqual([projBDir])
            expect(fake.searches.map((s) => s.dir)).not.toContain(projADir)

            const initsBefore = fake.inits.length
            const rescansBefore = fake.rescans.length
            const rs = await KiloIndexing.rescan(undefined, { collectionId: colId })
            expect(rs.state).toBe("In Progress")
            expect(rs.message).toBe("Queued rescan for 1 folders.")

            const jobs = KiloIndexing.listFleetJobs().filter((j) => j.action === "rescan")
            expect(jobs).toHaveLength(1)
            const job = must(jobs.at(0))
            expect(job.totalFolders).toBe(1)
            expect(job.priorityPaths).toEqual(["projB"])
            expect(job.includeRootFallback).toBe(false)
            expect(job.rootFallbackState).toBeUndefined()

            const doneJob = await waitJob(job.id)
            expect(doneJob.state).toBe("completed")
            expect(doneJob.errors).toEqual([])
            expect(doneJob.totalFolders).toBe(1)
            expect(doneJob.priorityPaths).toEqual(["projB"])

            const newInits = fake.inits.slice(initsBefore)
            const newRescans = fake.rescans.slice(rescansBefore)
            expect(newInits).not.toContain(projADir)
            expect(newRescans).not.toContain(projADir)
            expect(newInits).not.toContain(path.resolve(dir))
            expect(newRescans).not.toContain(path.resolve(dir))
            const touched = [...new Set([...newInits, ...newRescans])]
            expect(touched).toEqual([projBDir])
          },
        })
      } finally {
        KiloIndexing.cancelFleetJobs()
      }
    })
  })
})
