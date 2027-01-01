import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import {
  isAllowedSearchFile,
  resolveVirtualUnitMembers,
  type VectorDatabaseCollection,
  type VectorDatabaseInfo,
  type VectorStoreSearchResult,
} from "@kilocode/kilo-indexing/engine"
import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import * as Log from "@opencode-ai/core/util/log"
import type { SearchVectorInput } from "./indexing-worker-protocol"

const log = Log.create({ service: "kilocode-indexing-federation" })

const DEFAULT_TIMEOUT_MS = 6_000
const DEFAULT_CONCURRENCY = 4
const WORKER_SCORE_PAD = 1e-4
const SCORE_EPSILON = 1e-6

let timeoutMs = DEFAULT_TIMEOUT_MS

export function setFederationTimingForTests(ms?: number): void {
  timeoutMs = ms && ms > 0 ? ms : DEFAULT_TIMEOUT_MS
}

export type ProfileRef = { provider: string; modelId: string; dimension: number }

export type EmbedFn = (query: string) => Promise<number[] | undefined>

export type SearchVectorFn = (
  input: SearchVectorInput,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<VectorStoreSearchResult[]>

export type FederationDeps = {
  embed: EmbedFn
  searchVector: SearchVectorFn
}

export type StorePlan = {
  dbPath: string
  unitDir: string
  relPath: string
  kind: "folder" | "root"
  complete: boolean
  maxResults: number
  mappedPrefix?: string
  profile: ProfileRef
}

export type StorePlanResult =
  | { mode: "legacy" }
  | { mode: "empty" }
  | { mode: "federate"; stores: StorePlan[]; rootIncluded: boolean; includePaths?: string[] }

export type PlanStoresOptions = {
  discovered: VectorDatabaseInfo[]
  workspaceDir: string
  lancedbDir: string
  profile: ProfileRef
  includePaths?: string[] | null
  directoryPrefix?: string
  maxResults: number
}

export type MemberPlan = {
  rows: VectorDatabaseInfo[]
}

export type BatchResult = {
  plan: StorePlan
  ok: boolean
  hits: VectorStoreSearchResult[]
  timedOut?: boolean
}

export type MergeOptions = {
  minScore: number
  maxResults: number
  fileExtensions?: string[]
  includePaths?: string[]
  directoryPrefix?: string
}

export type SearchStoresOptions = MergeOptions & {
  stores: StorePlan[]
  timeoutMs?: number
  concurrency?: number
}

function contained(baseDir: string, target: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(target))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function realpathOf(dir: string): string {
  try {
    return realpathSync(path.resolve(dir))
  } catch (err) {
    log.debug("realpath fallback to resolved path", { dir, err })
    return path.resolve(dir)
  }
}

function relPosix(rootDir: string, unitDir: string): string {
  const rel = path.relative(path.resolve(rootDir), path.resolve(unitDir)).replaceAll("\\", "/")
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) return ""
  return rel
}

function cleanPrefix(prefix?: string): string | undefined {
  if (!prefix) return undefined
  const norm = prefix
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "")
  return norm && norm !== "." ? norm : undefined
}

export function mapPrefixToUnit(
  directoryPrefix: string | undefined,
  unitRelPath: string,
): { match: boolean; prefix?: string } {
  if (!unitRelPath) return { match: true, prefix: directoryPrefix }
  if (!directoryPrefix) return { match: true, prefix: undefined }
  const norm = cleanPrefix(directoryPrefix)
  if (!norm) return { match: true, prefix: undefined }
  if (norm === unitRelPath) return { match: true, prefix: undefined }
  if (norm.startsWith(`${unitRelPath}/`)) return { match: true, prefix: norm.slice(unitRelPath.length + 1) }
  if (unitRelPath.startsWith(`${norm}/`)) return { match: true, prefix: undefined }
  return { match: false }
}

function overfetch(maxResults: number, root: boolean): number {
  if (root) return Math.min(Math.max(maxResults * 4, 60), 200)
  return Math.min(Math.max(maxResults * 2, 30), 120)
}

function byOrder(a: StorePlan, b: StorePlan): number {
  const rank = (s: StorePlan) => (s.kind === "folder" ? 0 : 1)
  return rank(a) - rank(b) || a.relPath.localeCompare(b.relPath) || a.dbPath.localeCompare(b.dbPath)
}

function matchesProfile(d: VectorDatabaseInfo, profile: ProfileRef): boolean {
  return d.provider === profile.provider && d.modelId === profile.modelId && d.dimension === profile.dimension
}

function isFolderRow(
  d: VectorDatabaseInfo,
  rootDir: string,
  realRoot: string,
  profile: ProfileRef,
  lancedbDir: string,
): boolean {
  if (d.kind !== "unit" || !d.inWorkspace || d.isWholeWorkspace || !d.dbPath) return false
  if (!existsSync(d.dbPath) || !contained(lancedbDir, d.dbPath)) return false
  if (!matchesProfile(d, profile)) return false
  const dir = path.resolve(d.workspacePath)
  if (dir === rootDir || !relPosix(rootDir, dir)) return false
  return relPosix(realRoot, realpathOf(dir)).length > 0
}

function isRootRow(d: VectorDatabaseInfo, rootDir: string, profile: ProfileRef, lancedbDir: string): boolean {
  if (d.kind !== "unit" || !d.inWorkspace || !d.isWholeWorkspace || !d.dbPath) return false
  if (path.resolve(d.workspacePath) !== rootDir) return false
  if (!existsSync(d.dbPath) || !contained(lancedbDir, d.dbPath)) return false
  return matchesProfile(d, profile)
}

export function planStores(opts: PlanStoresOptions): StorePlanResult {
  const raw = opts.includePaths
  const normalized = normalizeIncludePaths(raw ?? undefined)
  if (raw != null && raw.length > 0 && (!normalized || normalized.length === 0)) return { mode: "empty" }

  const rootDir = path.resolve(opts.workspaceDir)
  const realRoot = realpathOf(rootDir)
  const folders = opts.discovered.filter((d) => isFolderRow(d, rootDir, realRoot, opts.profile, opts.lancedbDir))

  const toFolderPlan = (d: VectorDatabaseInfo): StorePlan | undefined => {
    const relPath = relPosix(rootDir, d.workspacePath)
    const mapped = mapPrefixToUnit(opts.directoryPrefix, relPath)
    if (!mapped.match) return undefined
    const prefix = cleanPrefix(mapped.prefix)
    return {
      dbPath: d.dbPath!,
      unitDir: path.resolve(d.workspacePath),
      relPath,
      kind: "folder",
      complete: d.complete,
      maxResults: overfetch(opts.maxResults, false),
      ...(prefix ? { mappedPrefix: prefix } : {}),
      profile: opts.profile,
    }
  }

  if (normalized && normalized.length > 0) {
    const overlap = folders.filter((d) => {
      const rel = relPosix(rootDir, d.workspacePath)
      return normalized.some((sel) => rel === sel || rel.startsWith(`${sel}/`) || sel.startsWith(`${rel}/`))
    })
    if (overlap.length === 0) return { mode: "legacy" }
    const stores = overlap
      .map(toFolderPlan)
      .filter((s): s is StorePlan => Boolean(s))
      .sort(byOrder)
    return { mode: "federate", stores, rootIncluded: false, includePaths: normalized }
  }

  const roots = opts.discovered.filter((d) => isRootRow(d, rootDir, opts.profile, opts.lancedbDir))
  if (folders.length === 0 && roots.length === 0) return { mode: "legacy" }

  const rootPrefix = cleanPrefix(opts.directoryPrefix)
  const rootPlans = roots.map((d) => ({
    dbPath: d.dbPath!,
    unitDir: path.resolve(d.workspacePath),
    relPath: "",
    kind: "root" as const,
    complete: d.complete,
    maxResults: overfetch(opts.maxResults, true),
    ...(rootPrefix ? { mappedPrefix: rootPrefix } : {}),
    profile: opts.profile,
  }))
  const folderPlans = folders.map(toFolderPlan).filter((s): s is StorePlan => Boolean(s))
  const stores = [...folderPlans, ...rootPlans].sort(byOrder)
  return { mode: "federate", stores, rootIncluded: rootPlans.length > 0 }
}

export function planMembers(opts: {
  col: VectorDatabaseCollection
  discovered: VectorDatabaseInfo[]
  workspaceDir: string
  lancedbDir: string
}): MemberPlan {
  const rootDir = path.resolve(opts.workspaceDir)
  const realRoot = realpathOf(rootDir)
  const profile: ProfileRef = {
    provider: opts.col.provider,
    modelId: opts.col.modelId,
    dimension: opts.col.dimension,
  }
  const okRow = (d: VectorDatabaseInfo) => isFolderRow(d, rootDir, realRoot, profile, opts.lancedbDir)
  const pool = resolveVirtualUnitMembers(opts.col, opts.discovered).filter(okRow)
  if (!opts.col.sourceIds?.length && opts.col.includePaths.length > 0) {
    const dirs = new Set(
      (normalizeIncludePaths(opts.col.includePaths) ?? []).map((sub) => path.resolve(opts.workspaceDir, sub)),
    )
    const extra = opts.discovered.filter((d) => okRow(d) && dirs.has(path.resolve(d.workspacePath)))
    pool.push(...extra)
  }
  const seen = new Map<string, VectorDatabaseInfo>()
  for (const d of pool) {
    const key = realpathOf(d.workspacePath)
    if (!seen.has(key)) seen.set(key, d)
  }
  const rows = [...seen.values()].sort((a, b) => {
    const ar = relPosix(rootDir, a.workspacePath)
    const br = relPosix(rootDir, b.workspacePath)
    return ar.localeCompare(br)
  })
  return { rows }
}

function rePrefix(hit: VectorStoreSearchResult, unitRel: string): VectorStoreSearchResult | undefined {
  const raw = hit.payload?.filePath
  if (typeof raw !== "string" || !hit.payload) return undefined
  const clean = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")
  const joined = unitRel ? path.posix.join(unitRel, clean) : path.posix.normalize(clean)
  const filePath = path.posix.normalize(joined).replace(/^(?:\.\/)+/, "")
  if (
    !filePath ||
    filePath === "." ||
    filePath === ".." ||
    filePath.startsWith("../") ||
    path.posix.isAbsolute(filePath)
  ) {
    return undefined
  }
  return { ...hit, payload: { ...hit.payload, filePath } }
}

export function mergeHits(batches: BatchResult[], opts: MergeOptions): VectorStoreSearchResult[] {
  const covered = [
    ...new Set(
      batches
        .filter((b) => b.ok && b.plan.kind === "folder" && b.plan.relPath && b.plan.complete)
        .map((b) => b.plan.relPath),
    ),
  ]
  const prefix = cleanPrefix(opts.directoryPrefix)
  const incl = opts.includePaths && opts.includePaths.length > 0 ? opts.includePaths : undefined
  const exts = opts.fileExtensions ? new Set(opts.fileExtensions) : undefined
  const seen = new Map<string, { hit: VectorStoreSearchResult; complete: boolean; seq: number }>()
  let seq = 0

  for (const batch of batches) {
    if (!batch.ok) continue
    for (const rawHit of batch.hits) {
      const item = rePrefix(rawHit, batch.plan.relPath)
      if (!item || !item.payload) continue
      const filePath = item.payload.filePath
      if (item.score < opts.minScore - SCORE_EPSILON) continue
      if (!isAllowedSearchFile(filePath, exts)) continue
      if (prefix && filePath !== prefix && !filePath.startsWith(`${prefix}/`)) continue
      if (incl && !incl.some((sel) => filePath === sel || filePath.startsWith(`${sel}/`))) continue
      if (batch.plan.kind === "root" && covered.some((rel) => filePath === rel || filePath.startsWith(`${rel}/`)))
        continue

      const key = [filePath, item.payload.startLine, item.payload.endLine, item.payload.codeChunk].join("\0")
      const prev = seen.get(key)
      if (!prev) {
        seen.set(key, { hit: item, complete: batch.plan.complete, seq: seq++ })
        continue
      }
      if (item.score > prev.hit.score || (item.score === prev.hit.score && batch.plan.complete && !prev.complete)) {
        seen.set(key, { hit: item, complete: batch.plan.complete, seq: prev.seq })
      }
    }
  }

  return [...seen.values()]
    .sort((a, b) => b.hit.score - a.hit.score || a.seq - b.seq)
    .slice(0, opts.maxResults)
    .map((entry) => entry.hit)
}

export async function searchStores(
  query: string,
  opts: SearchStoresOptions,
  deps: FederationDeps,
): Promise<VectorStoreSearchResult[]> {
  if (opts.stores.length === 0) return []
  const vector = await deps.embed(query)
  if (!vector || vector.length === 0) return []

  const perTimeout = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : timeoutMs
  const lanes = Math.max(1, Math.min(opts.concurrency ?? DEFAULT_CONCURRENCY, opts.stores.length))
  const slots: Array<BatchResult | undefined> = []
  let cursor = 0
  log.debug("federation plan summary", {
    mode: "federate",
    stores: opts.stores.length,
    includePaths: opts.includePaths,
  })

  const queryOne = async (plan: StorePlan): Promise<BatchResult> => {
    const input: SearchVectorInput = {
      dbPath: plan.dbPath,
      queryVector: vector,
      minScore: Math.max(0, opts.minScore - WORKER_SCORE_PAD),
      maxResults: plan.maxResults,
      allowPartial: true,
      expectedProfile: {
        provider: plan.profile.provider,
        modelId: plan.profile.modelId,
        dimension: plan.profile.dimension,
      },
      ...(plan.mappedPrefix ? { directoryPrefix: plan.mappedPrefix } : {}),
    }
    const base = Promise.resolve()
      .then(() => deps.searchVector(input, { timeoutMs: perTimeout }))
      .then(
        (hits) => ({ ok: true as const, hits }),
        (err: unknown) => {
          log.debug("federation store search failed", { dbPath: plan.dbPath, err })
          return { ok: false as const, hits: [] as VectorStoreSearchResult[] }
        },
      )
    const gate = Promise.withResolvers<"timeout">()
    const timer = setTimeout(() => gate.resolve("timeout"), perTimeout)
    try {
      const raced = await Promise.race([base, gate.promise])
      if (raced === "timeout") {
        log.debug("federation store search timed out", { dbPath: plan.dbPath, timeoutMs: perTimeout })
        return { plan, ok: false, hits: [], timedOut: true }
      }
      return { plan, ok: raced.ok, hits: raced.hits }
    } finally {
      clearTimeout(timer)
    }
  }

  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (;;) {
        const idx = cursor++
        if (idx >= opts.stores.length) return
        const plan = opts.stores[idx]
        if (!plan) return
        slots[idx] = await queryOne(plan)
      }
    }),
  )

  const batches = slots.filter((s): s is BatchResult => Boolean(s))
  const failed = batches.filter((b) => !b.ok)
  if (failed.length > 0) {
    log.warn("federation search degraded", {
      failed: failed.length,
      timedOut: failed.filter((b) => b.timedOut).length,
      relPaths: failed.slice(0, 20).map((b) => b.plan.relPath || b.plan.unitDir),
    })
  }
  return mergeHits(batches, opts)
}
