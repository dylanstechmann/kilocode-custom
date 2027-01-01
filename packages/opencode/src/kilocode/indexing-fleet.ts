import { existsSync, lstatSync, realpathSync, type Dirent } from "node:fs"
import { readdir } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import * as Log from "@opencode-ai/core/util/log"
import {
  computeCacheFilename,
  computeLanceDBName,
  getEmbeddingProfileKey,
  sanitizeShortError,
  type EmbedderProvider,
} from "@kilocode/kilo-indexing/engine"
import { ignoredWorkspaceFolders } from "@kilocode/kilo-indexing/root-ignore"

const log = Log.create({ service: "indexing-fleet" })

export const MAX_CONSECUTIVE_PRIORITY = 4
export const BACKGROUND_AGE_PROMOTE_MS = 120_000
export const MAINT_DEFERRAL_CAP = 2
export const MAINT_DEFER_DELAY_MS = 2_000

const JOB_RETENTION_MS = 30 * 60_000
const FINISHED_MAP_CAP = 32
const LIST_JOBS_RUNNING_CAP = 16
const LIST_JOBS_FINISHED_CAP = 10
const MAX_ERRORS = 20
const EXCLUDED_DIRS = new Set(["node_modules", "vendor", "bower_components"])

export type FleetAction = "index" | "rescan" | "compact" | "prune" | "clean"
export type FleetJobState = "running" | "completed" | "completed_with_errors" | "cancelled"
export type FleetTrigger = "manual" | "auto"
export type FleetProfile = { provider: EmbedderProvider; modelId: string; dimension: number }

export type FleetTarget = {
  relPath: string
  unitDir: string
  canonicalDir: string
  profile: FleetProfile
  ancestorRoot?: string
  baseline?: string
  isRootFallback?: boolean
  dbPath: string
  cachePath?: string
}

export type FleetBridge = {
  scan(
    target: FleetTarget,
    opts: {
      jobId: string
      action: "index" | "rescan"
      signal: AbortSignal
      onProgress?: (p: { processedFiles?: number; totalFiles?: number; phase?: string }) => void
    },
  ): Promise<{ state: string; message: string }>
  maintain(
    target: FleetTarget,
    opts: {
      jobId: string
      kind: "compact" | "prune" | "clean"
      signal: AbortSignal
      onPhase?: (phase: "prune" | "compact") => void
    },
  ): Promise<{
    skipped?: "scan_in_progress" | "not_indexed" | "cancelled"
    reclaimedBytes: number
    removedFiles: number
    removedChunks: number
  }>
}

export type FleetJobSnapshot = {
  id: string
  workspaceRoot: string
  profile: FleetProfile
  action: FleetAction
  trigger: FleetTrigger
  state: FleetJobState
  startedAt: number
  updatedAt: number
  completedAt?: number
  totalFolders: number
  completedFolders: number
  queuedPriority: number
  queuedBackground: number
  activeFolderCount: number
  currentFolder?: string
  active: Array<{
    relPath: string
    phase: "starting" | "scan" | "prune" | "compact"
    processedFiles?: number
    totalFiles?: number
  }>
  priorityPaths: string[]
  reclaimedBytes: number
  removedFiles: number
  removedChunks: number
  // Total failed non-root folder count; root fallback failure is flagged via rootFallbackState === "error" and errors.
  failed: number
  errors: Array<{ relPath: string; message: string }>
  deduped?: boolean
  rootFallbackState?: "queued" | "running" | "completed" | "cancelled" | "error"
  includeRootFallback: boolean
}

export type MaintenanceItemSnapshot = {
  dbPath: string
  kind: "compact" | "prune" | "clean"
  state: "queued" | "running"
  unitDir: string
  deferrals?: number
}

export type MaintenanceQueueSnapshot = {
  queued: number
  running: number
  current?: string
  items: MaintenanceItemSnapshot[]
}

export type CreateIndexingFleetOptions = {
  root: string
  profile: FleetProfile
  bridge: FleetBridge
  scanConcurrency?: number
  maintenanceConcurrency?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  autoMaintenance?: { initialDelayMs?: number; intervalMs?: number; enabled?: boolean }
  onStopReason?: (target: FleetTarget, reason: string) => void
  listAutoMaintenanceTargets?: () => Promise<FleetTarget[]>
}

type Phase = "starting" | "scan" | "prune" | "compact"
type MaintKind = "compact" | "prune" | "clean"
type RootState = NonNullable<FleetJobSnapshot["rootFallbackState"]>

type Item = {
  job: Job
  target: FleetTarget
  isRoot: boolean
  kind: "scan" | "maint"
  maintKind?: MaintKind
  ac: AbortController
  phase: Phase
  lane: "priority" | "background"
  enqueuedAt: number
  notBefore: number
  deferrals: number
  settled: boolean
  done: boolean
  paused: boolean
  active: boolean
  requeue: boolean
  processedFiles?: number
  totalFiles?: number
}

type Job = {
  id: string
  seq: number
  workspaceRoot: string
  profile: FleetProfile
  action: FleetAction
  trigger: FleetTrigger
  state: FleetJobState
  startedAt: number
  updatedAt: number
  completedAt?: number
  priorityPaths: string[]
  reclaimedBytes: number
  removedFiles: number
  removedChunks: number
  failedCount: number
  errors: Array<{ relPath: string; message: string }>
  items: Item[]
  rootItem?: Item
  rootFallbackState?: RootState
  includeRootFallback: boolean
}

const isMaintAction = (action: FleetAction): action is MaintKind =>
  action === "compact" || action === "prune" || action === "clean"

const maintKindOf = (action: FleetAction): MaintKind | undefined => (isMaintAction(action) ? action : undefined)

const initialPhase = (action: FleetAction): Phase => {
  if (action === "index" || action === "rescan") return "starting"
  return action === "compact" ? "compact" : "prune"
}

const cleanRel = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined
  const posix = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "")
  if (!posix || posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) return undefined
  const parts = posix.split("/").filter((seg) => seg.length > 0 && seg !== ".")
  if (parts.length === 0 || parts.some((seg) => seg === "..")) return undefined
  return parts.join("/")
}

const normalizePriorityPaths = (paths?: readonly string[]): string[] => {
  const out: string[] = []
  for (const raw of paths ?? []) {
    const rel = cleanRel(raw)
    if (!rel || out.includes(rel)) continue
    out.push(rel)
  }
  return out
}

const matchesPriority = (relPath: string, p: string): boolean => {
  if (!relPath || !p) return false
  return relPath === p || relPath.startsWith(`${p}/`) || p.startsWith(`${relPath}/`)
}

const matchesAnyPriority = (relPath: string, paths: readonly string[]): boolean =>
  paths.some((p) => matchesPriority(relPath, p))

const rankOf = (relPath: string, paths: readonly string[]): number => {
  const idx = paths.findIndex((p) => matchesPriority(relPath, p))
  return idx === -1 ? paths.length : idx
}

const targetKeyOf = (target: FleetTarget): string => `${target.canonicalDir}\0${getEmbeddingProfileKey(target.profile)}`

const contained = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child)
  return rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

const realpathOr = (dir: string): string => {
  try {
    return realpathSync(dir)
  } catch (err) {
    log.debug("realpath fallback", { dir, err })
    return path.resolve(dir)
  }
}

const errMessage = (err: unknown): string => sanitize(err instanceof Error ? err.message : String(err))

const sanitize = (msg: unknown): string => {
  const cleaned = sanitizeShortError(String(msg ?? "").replace(/[\u0000-\u001F\u007F]/g, " "), 300)
  return cleaned || "Indexing error"
}

const readTopDirs = async (root: string): Promise<Dirent[]> => {
  try {
    return await readdir(root, { withFileTypes: true })
  } catch (err) {
    log.warn("failed to read workspace folders", { root, err })
    return []
  }
}

export async function listWorkspaceFolderNames(root: string): Promise<string[]> {
  const entries = await readTopDirs(root)
  const names = entries
    .filter(
      (entry) =>
        entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".") && !EXCLUDED_DIRS.has(entry.name),
    )
    .map((entry) => entry.name)
  if (names.length === 0) return []
  const ignored = await ignoredWorkspaceFolders(root, names)
  return names.filter((name) => !ignored.has(name)).sort()
}

export function buildFleetTarget(input: {
  workspaceRoot: string
  relPath: string
  profile: FleetProfile
  lancedbDir: string
  cacheDirectory: string
  baseline?: string
}): FleetTarget {
  const rootResolved = path.resolve(input.workspaceRoot)
  const rel = input.relPath ? (cleanRel(input.relPath) ?? input.relPath) : ""
  const unitDir = rel ? path.resolve(rootResolved, rel) : rootResolved
  let baseline: string | undefined = input.baseline
  if (rel && input.baseline) {
    const candidate = path.resolve(input.baseline, rel)
    baseline = existsSync(candidate) ? candidate : undefined
  }
  return {
    relPath: rel,
    unitDir,
    canonicalDir: realpathOr(unitDir),
    profile: { ...input.profile },
    ...(rel ? { ancestorRoot: rootResolved } : { isRootFallback: true }),
    ...(baseline !== undefined ? { baseline } : {}),
    dbPath: path.join(input.lancedbDir, computeLanceDBName(unitDir, input.profile)),
    cachePath: path.join(input.cacheDirectory, computeCacheFilename(unitDir, input.profile)),
  }
}

export async function enumerateFleetTargets(input: {
  root: string
  profile: FleetProfile
  lancedbDir: string
  cacheDirectory: string
  relPaths?: string[]
  includeRootFallback?: boolean
  baseline?: string
  extraRelPaths?: string[]
}): Promise<{ targets: FleetTarget[]; missing: string[] }> {
  const rootResolved = path.resolve(input.root)
  const realRoot = realpathOr(rootResolved)
  const mk = (rel: string) =>
    buildFleetTarget({
      workspaceRoot: rootResolved,
      relPath: rel,
      profile: input.profile,
      lancedbDir: input.lancedbDir,
      cacheDirectory: input.cacheDirectory,
      ...(input.baseline !== undefined ? { baseline: input.baseline } : {}),
    })

  const validateDir = (rel: string): boolean => {
    const candidate = path.resolve(rootResolved, rel)
    if (!contained(rootResolved, candidate)) return false
    try {
      const st = lstatSync(candidate)
      if (!st.isDirectory() || st.isSymbolicLink()) return false
      const realCandidate = realpathSync(candidate)
      return contained(realRoot, realCandidate)
    } catch (err) {
      log.debug("fleet target validation skipped path", { candidate, err })
      return false
    }
  }

  const targets: FleetTarget[] = []
  const missing: string[] = []

  if (input.relPaths && input.relPaths.length > 0) {
    const seen = new Set<string>()
    for (const raw of input.relPaths) {
      const rel = cleanRel(raw)
      if (!rel || seen.has(rel)) {
        if (!rel && !missing.includes(String(raw))) missing.push(String(raw))
        continue
      }
      seen.add(rel)
      if (validateDir(rel)) targets.push(mk(rel))
      else missing.push(String(raw))
    }
  } else {
    const base = await listWorkspaceFolderNames(rootResolved)
    const extras: string[] = []
    for (const raw of input.extraRelPaths ?? []) {
      const rel = cleanRel(raw)
      if (!rel || base.includes(rel) || extras.includes(rel) || !validateDir(rel)) continue
      extras.push(rel)
    }
    const ignoredExtras = extras.length > 0 ? await ignoredWorkspaceFolders(rootResolved, extras) : new Set<string>()
    const all = [...base, ...extras.filter((rel) => !ignoredExtras.has(rel))].sort()
    for (const rel of all) {
      if (validateDir(rel)) targets.push(mk(rel))
    }
  }

  if (input.includeRootFallback === true) targets.push(mk(""))
  return { targets, missing }
}

export function createIndexingFleet(deps: CreateIndexingFleetOptions) {
  const workspaceRoot = path.resolve(deps.root)
  const profile = deps.profile
  const bridge = deps.bridge
  const scanLimit = deps.scanConcurrency && deps.scanConcurrency > 0 ? Math.floor(deps.scanConcurrency) : 1
  const maintLimit =
    deps.maintenanceConcurrency && deps.maintenanceConcurrency > 0 ? Math.floor(deps.maintenanceConcurrency) : 1
  const now = deps.now ?? (() => Date.now())
  const setTimerFn = deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimerFn = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))

  const autoEnabled = deps.autoMaintenance !== undefined && deps.autoMaintenance.enabled !== false
  const autoInitialMs = deps.autoMaintenance?.initialDelayMs ?? 300_000
  const autoIntervalMs = deps.autoMaintenance?.intervalMs ?? 1_800_000

  const jobs = new Map<string, Job>()
  const priorityQueue: Item[] = []
  const backgroundQueue: Item[] = []
  const activeItems = new Set<Item>()
  const activeByDir = new Map<string, number>()
  const handles = new Set<unknown>()

  let disposed = false
  let pumping = false
  let consecutivePriority = 0
  let activeScans = 0
  let activeMaint = 0
  let seq = 0
  let deferTimer: unknown
  let deferAt: number | undefined

  const scheduleTimer = (fn: () => void, ms: number): unknown => {
    let handle: unknown
    handle = setTimerFn(() => {
      handles.delete(handle)
      fn()
    }, ms)
    handles.add(handle)
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
    return handle
  }

  const clearTracked = (handle: unknown) => {
    if (handle === undefined) return
    handles.delete(handle)
    clearTimerFn(handle)
  }

  const clearDeferTimer = () => {
    if (deferTimer !== undefined) clearTracked(deferTimer)
    deferTimer = undefined
    deferAt = undefined
  }

  const sweepQueues = () => {
    const drop = (item: Item) => item.settled || item.done || item.job.state !== "running"
    for (let i = priorityQueue.length - 1; i >= 0; i--) {
      const item = priorityQueue[i]
      if (item && drop(item)) priorityQueue.splice(i, 1)
    }
    for (let i = backgroundQueue.length - 1; i >= 0; i--) {
      const item = backgroundQueue[i]
      if (item && drop(item)) backgroundQueue.splice(i, 1)
    }
  }

  const removeFrom = (arr: Item[], item: Item) => {
    const idx = arr.indexOf(item)
    if (idx >= 0) arr.splice(idx, 1)
  }

  const finishJobIfDone = (job: Job) => {
    if (job.state !== "running") return
    if (!job.items.every((item) => item.settled)) return
    if (job.rootItem && !job.rootItem.settled) return
    job.state = job.errors.length > 0 || job.rootFallbackState === "error" ? "completed_with_errors" : "completed"
    job.completedAt = now()
    job.updatedAt = job.completedAt
    log.info("fleet job finished", {
      jobId: job.id,
      action: job.action,
      trigger: job.trigger,
      state: job.state,
      completedFolders: job.items.filter((item) => item.settled).length,
      failed: job.failedCount,
      reclaimedBytes: job.reclaimedBytes,
    })
  }

  const recordError = (job: Job, relPath: string, message: unknown, isRoot = false) => {
    const clean = sanitize(message)
    if (!isRoot) job.failedCount += 1
    if (job.errors.length < MAX_ERRORS) job.errors.push({ relPath, message: clean })
    log.warn("fleet job item failed", {
      jobId: job.id,
      action: job.action,
      trigger: job.trigger,
      relPath,
      message: clean,
    })
  }

  const settle = (item: Item) => {
    item.settled = true
    item.done = true
    item.job.updatedAt = now()
  }

  const safeStopReason = (target: FleetTarget, reason: string) => {
    try {
      deps.onStopReason?.(target, reason)
    } catch (err) {
      log.warn("onStopReason callback failed", { err })
    }
  }

  const snapshotOf = (job: Job, deduped = false): FleetJobSnapshot => {
    const runningItems = [...activeItems].filter((item) => item.job === job && !item.settled)
    const folderActive = runningItems.filter((item) => !item.isRoot)
    const active: FleetJobSnapshot["active"] = folderActive.map((item) => ({
      relPath: item.target.relPath,
      phase: item.phase,
      ...(item.processedFiles !== undefined ? { processedFiles: item.processedFiles } : {}),
      ...(item.totalFiles !== undefined ? { totalFiles: item.totalFiles } : {}),
    }))
    const root = job.rootItem
    if (root && !root.settled && job.rootFallbackState === "running") {
      active.push({
        relPath: "",
        phase: root.phase,
        ...(root.processedFiles !== undefined ? { processedFiles: root.processedFiles } : {}),
        ...(root.totalFiles !== undefined ? { totalFiles: root.totalFiles } : {}),
      })
    }
    const completedFolders = job.items.reduce((n, item) => n + (item.settled ? 1 : 0), 0)
    const queuedPriority = priorityQueue.reduce((n, item) => n + (item.job === job && !item.settled ? 1 : 0), 0)
    const queuedBackground = backgroundQueue.reduce((n, item) => n + (item.job === job && !item.settled ? 1 : 0), 0)
    const first = folderActive.at(0)
    const snap: FleetJobSnapshot = {
      id: job.id,
      workspaceRoot: job.workspaceRoot,
      profile: { ...job.profile },
      action: job.action,
      trigger: job.trigger,
      state: job.state,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
      totalFolders: job.items.length,
      completedFolders,
      queuedPriority,
      queuedBackground,
      activeFolderCount: folderActive.length,
      ...(first ? { currentFolder: first.target.relPath } : {}),
      active,
      priorityPaths: [...job.priorityPaths],
      reclaimedBytes: job.reclaimedBytes,
      removedFiles: job.removedFiles,
      removedChunks: job.removedChunks,
      failed: job.failedCount,
      errors: job.errors.map((entry) => ({ ...entry })),
      ...(deduped ? { deduped: true } : {}),
      ...(job.rootItem ? { rootFallbackState: job.rootFallbackState ?? "queued" } : {}),
      includeRootFallback: job.includeRootFallback,
    }
    return snap
  }

  const pruneJobs = () => {
    const cutoff = now() - JOB_RETENTION_MS
    for (const [id, job] of jobs) {
      if (job.state === "running") continue
      if ((job.completedAt ?? job.updatedAt) <= cutoff) jobs.delete(id)
    }
    const finished = [...jobs.values()]
      .filter((job) => job.state !== "running")
      .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || b.seq - a.seq)
    for (let i = FINISHED_MAP_CAP; i < finished.length; i++) {
      const old = finished[i]
      if (old) jobs.delete(old.id)
    }
  }

  const orderJobPriority = (job: Job) => {
    const mine = priorityQueue
      .filter((item) => item.job === job && !item.settled)
      .map((item) => ({ item, rank: rankOf(item.target.relPath, job.priorityPaths) }))
      .sort((a, b) => a.rank - b.rank)
      .map((entry) => entry.item)
    let pos = 0
    for (let i = 0; i < priorityQueue.length; i++) {
      if (priorityQueue[i]?.job !== job) continue
      const next = mine[pos]
      pos += 1
      if (next) priorityQueue[i] = next
    }
  }

  const promote = (job: Job, paths?: string[]) => {
    const merged = [...normalizePriorityPaths(paths)]
    for (const p of job.priorityPaths) if (!merged.includes(p)) merged.push(p)
    job.priorityPaths = merged
    const moving = backgroundQueue.filter(
      (item) =>
        item.job === job && !item.settled && !item.done && matchesAnyPriority(item.target.relPath, job.priorityPaths),
    )
    if (moving.length > 0) {
      const set = new Set(moving)
      for (let i = backgroundQueue.length - 1; i >= 0; i--) {
        const item = backgroundQueue[i]
        if (item && set.has(item)) backgroundQueue.splice(i, 1)
      }
      for (const item of moving) {
        item.lane = "priority"
        if (!priorityQueue.includes(item)) priorityQueue.push(item)
      }
    }
    orderJobPriority(job)
    job.updatedAt = now()
  }

  const isEligible = (item: Item): boolean => {
    if (disposed || item.settled || item.done || item.paused || item.job.state !== "running") return false
    if (item.ac.signal.aborted || item.active) return false
    if (item.notBefore > now()) return false
    if (item.kind === "scan" && activeScans >= scanLimit) return false
    if (item.kind === "maint" && activeMaint >= maintLimit) return false
    if ((activeByDir.get(item.target.canonicalDir) ?? 0) > 0) return false
    return true
  }

  const pickNext = (): Item | undefined => {
    let firstBg: Item | undefined
    let oldestBg: Item | undefined
    for (const item of backgroundQueue) {
      if (!isEligible(item)) continue
      firstBg ??= item
      if (!oldestBg || item.enqueuedAt < oldestBg.enqueuedAt) oldestBg = item
    }
    const p = priorityQueue.find(isEligible)
    if (oldestBg && now() - oldestBg.enqueuedAt >= BACKGROUND_AGE_PROMOTE_MS) {
      removeFrom(backgroundQueue, oldestBg)
      consecutivePriority = 0
      return oldestBg
    }
    if (consecutivePriority < MAX_CONSECUTIVE_PRIORITY && p) {
      removeFrom(priorityQueue, p)
      consecutivePriority += 1
      return p
    }
    if (firstBg) {
      removeFrom(backgroundQueue, firstBg)
      consecutivePriority = 0
      return firstBg
    }
    if (p) {
      removeFrom(priorityQueue, p)
      consecutivePriority = 1
      return p
    }
    return undefined
  }

  const pickRoot = (): Item | undefined => {
    if (activeScans >= scanLimit) return undefined
    for (const job of jobs.values()) {
      if (job.state !== "running" || !job.rootItem) continue
      const item = job.rootItem
      if (job.rootFallbackState !== "queued" || item.settled || item.paused || item.ac.signal.aborted) continue
      if (!job.items.every((child) => child.settled)) continue
      if (item.notBefore > now()) continue
      if ((activeByDir.get(item.target.canonicalDir) ?? 0) > 0) continue
      return item
    }
    return undefined
  }

  const scheduleDeferTimer = () => {
    if (disposed) {
      clearDeferTimer()
      return
    }
    let earliest: number | undefined
    for (const queue of [backgroundQueue, priorityQueue]) {
      for (const item of queue) {
        if (item.settled || item.job.state !== "running" || item.notBefore <= now()) continue
        if (earliest === undefined || item.notBefore < earliest) earliest = item.notBefore
      }
    }
    if (earliest === undefined) {
      clearDeferTimer()
      return
    }
    if (deferTimer !== undefined && deferAt !== undefined && deferAt <= earliest) return
    clearDeferTimer()
    deferAt = earliest
    deferTimer = scheduleTimer(
      () => {
        deferTimer = undefined
        deferAt = undefined
        pump()
      },
      Math.max(0, earliest - now()),
    )
  }

  const runScan = async (item: Item) => {
    const job = item.job
    item.phase = "scan"
    const res = await bridge.scan(item.target, {
      jobId: job.id,
      action: job.action === "rescan" ? "rescan" : "index",
      signal: item.ac.signal,
      onProgress: (p) => {
        if (item.settled || disposed) return
        if (p.processedFiles !== undefined) item.processedFiles = p.processedFiles
        if (p.totalFiles !== undefined) item.totalFiles = p.totalFiles
        if (p.phase === "starting" || p.phase === "scan" || p.phase === "prune" || p.phase === "compact")
          item.phase = p.phase
        job.updatedAt = now()
      },
    })
    if (item.settled || item.ac.signal.aborted || item.paused || job.state !== "running") return
    if (res.state === "Error") {
      recordError(job, item.target.relPath, res.message || "Indexing failed", item.isRoot)
      if (item.isRoot) job.rootFallbackState = "error"
      settle(item)
      return
    }
    if (item.isRoot) job.rootFallbackState = "completed"
    settle(item)
  }

  const runMaintain = async (item: Item) => {
    const job = item.job
    const kind: MaintKind = item.maintKind ?? "clean"
    item.phase = kind === "compact" ? "compact" : "prune"
    const res = await bridge.maintain(item.target, {
      jobId: job.id,
      kind,
      signal: item.ac.signal,
      onPhase: (phase) => {
        if (item.settled || disposed) return
        item.phase = phase
        job.updatedAt = now()
      },
    })
    if (item.settled || item.ac.signal.aborted || item.paused || job.state !== "running") return
    if (res.skipped === "not_indexed") {
      settle(item)
      return
    }
    if (res.skipped === "scan_in_progress" || res.skipped === "cancelled") {
      if (item.deferrals < MAINT_DEFERRAL_CAP) {
        item.deferrals += 1
        item.lane = "background"
        item.requeue = true
        job.updatedAt = now()
        return
      }
      log.info("fleet maintenance skipped: folder still indexing", {
        jobId: job.id,
        action: job.action,
        trigger: job.trigger,
        relPath: item.target.relPath,
      })
      settle(item)
      return
    }
    job.reclaimedBytes += res.reclaimedBytes
    job.removedFiles += res.removedFiles
    job.removedChunks += res.removedChunks
    settle(item)
  }

  const release = (item: Item) => {
    if (!item.active) return
    item.active = false
    activeItems.delete(item)
    const count = activeByDir.get(item.target.canonicalDir) ?? 0
    if (count <= 1) activeByDir.delete(item.target.canonicalDir)
    else activeByDir.set(item.target.canonicalDir, count - 1)
    if (item.kind === "scan") activeScans = Math.max(0, activeScans - 1)
    else activeMaint = Math.max(0, activeMaint - 1)
  }

  const runItem = async (item: Item): Promise<void> => {
    try {
      if (item.kind === "scan") await runScan(item)
      else await runMaintain(item)
    } catch (err) {
      if (!item.settled && !item.ac.signal.aborted && !item.paused && item.job.state === "running" && !disposed) {
        recordError(item.job, item.target.relPath, errMessage(err), item.isRoot)
        if (item.isRoot) item.job.rootFallbackState = "error"
        settle(item)
      } else {
        log.debug("fleet item bridge settled after abort/settle", { err })
      }
    } finally {
      release(item)
      if (item.requeue) {
        item.requeue = false
        if (!disposed && !item.settled && item.job.state === "running" && !item.paused && !item.ac.signal.aborted) {
          item.notBefore = now() + MAINT_DEFER_DELAY_MS
          item.lane = "background"
          backgroundQueue.push(item)
        }
      }
      sweepQueues()
      finishJobIfDone(item.job)
      pump()
    }
  }

  const startItem = (item: Item) => {
    removeFrom(priorityQueue, item)
    removeFrom(backgroundQueue, item)
    item.active = true
    item.phase = item.kind === "scan" ? "scan" : item.phase
    activeItems.add(item)
    activeByDir.set(item.target.canonicalDir, (activeByDir.get(item.target.canonicalDir) ?? 0) + 1)
    if (item.kind === "scan") activeScans += 1
    else activeMaint += 1
    if (item.isRoot) {
      item.job.rootFallbackState = "running"
      item.phase = "scan"
    }
    item.job.updatedAt = now()
    void runItem(item)
  }

  function pump() {
    if (pumping || disposed) return
    pumping = true
    try {
      for (;;) {
        const next = pickNext()
        if (next) {
          startItem(next)
          continue
        }
        const root = pickRoot()
        if (!root) break
        startItem(root)
      }
      sweepQueues()
      scheduleDeferTimer()
      for (const job of jobs.values()) finishJobIfDone(job)
    } finally {
      pumping = false
    }
  }

  const cancelOne = (job: Job, reason: string): boolean => {
    if (job.state !== "running") return false
    job.state = "cancelled"
    job.completedAt = now()
    job.updatedAt = job.completedAt
    const interrupted: Item[] = []
    for (const item of job.items) {
      if (item.settled) continue
      item.settled = true
      item.done = true
      interrupted.push(item)
    }
    const root = job.rootItem
    if (root && !root.settled) {
      root.settled = true
      root.done = true
      job.rootFallbackState = "cancelled"
      interrupted.push(root)
    }
    for (const item of interrupted) {
      safeStopReason(item.target, reason)
      item.ac.abort(new Error(reason))
    }
    return true
  }

  const makeRootTarget = (targets: FleetTarget[], provided?: FleetTarget): FleetTarget => {
    if (provided) return { ...provided, relPath: "", isRootFallback: true }
    const first = targets.at(0)
    const lancedbDir = first ? path.dirname(first.dbPath) : path.join(workspaceRoot, ".lancedb")
    const cacheDirectory = first?.cachePath ? path.dirname(first.cachePath) : lancedbDir
    return buildFleetTarget({ workspaceRoot, relPath: "", profile, lancedbDir, cacheDirectory })
  }

  const makeItem = (job: Job, target: FleetTarget, isRoot: boolean): Item => ({
    job,
    target,
    isRoot,
    kind: isRoot || !isMaintAction(job.action) ? "scan" : "maint",
    ...(!isRoot && isMaintAction(job.action) ? { maintKind: job.action } : {}),
    ac: new AbortController(),
    phase: isRoot ? "starting" : initialPhase(job.action),
    lane: !isRoot && matchesAnyPriority(target.relPath, job.priorityPaths) ? "priority" : "background",
    enqueuedAt: now(),
    notBefore: 0,
    deferrals: 0,
    settled: false,
    done: false,
    paused: false,
    active: false,
    requeue: false,
  })

  const sameTargets = (job: Job, keys: Set<string>): boolean => {
    if (job.items.length !== keys.size) return false
    return job.items.every((item) => keys.has(targetKeyOf(item.target)))
  }

  const scheduleAuto = (ms: number) => {
    if (!autoEnabled || disposed) return
    scheduleTimer(() => {
      if (disposed) return
      scheduleAuto(autoIntervalMs)
      void runAutoMaintenanceOnce().catch((err) => log.warn("auto maintenance tick failed", { err }))
    }, ms)
  }

  const runAutoMaintenanceOnce = async (): Promise<FleetJobSnapshot | null> => {
    if (disposed) return null
    const autoCleanRunning = () =>
      [...jobs.values()].some((job) => job.state === "running" && job.trigger === "auto" && job.action === "clean")
    if (autoCleanRunning() || !deps.listAutoMaintenanceTargets) return null
    let listed: FleetTarget[]
    try {
      listed = await deps.listAutoMaintenanceTargets()
    } catch (err) {
      log.warn("listAutoMaintenanceTargets failed", { err })
      return null
    }
    if (disposed || autoCleanRunning()) return null
    const folders = (listed ?? []).filter((target) => target.relPath !== "" && !target.isRootFallback)
    if (folders.length === 0) return null
    return startJob({ action: "clean", trigger: "auto", targets: folders, includeRootFallback: false })
  }

  async function startJob(input: {
    action: FleetAction
    trigger?: FleetTrigger
    targets: FleetTarget[]
    priorityPaths?: string[]
    includeRootFallback?: boolean
  }): Promise<FleetJobSnapshot> {
    pruneJobs()
    const trigger: FleetTrigger = input.trigger ?? "manual"
    const allTargets = input.targets ?? []
    const autoIndex = trigger === "auto" && input.action === "index"
    let nonRoot: FleetTarget[] = []
    const keys = new Set<string>()
    for (const target of allTargets) {
      if (target.relPath === "" || target.isRootFallback) continue
      const key = targetKeyOf(target)
      if (keys.has(key)) continue
      keys.add(key)
      nonRoot.push(target)
    }
    const explicitRoot = allTargets.find((target) => target.relPath === "" || target.isRootFallback)
    const hasRoot = autoIndex ? false : input.includeRootFallback === true || explicitRoot !== undefined
    const priorityPaths = normalizePriorityPaths(input.priorityPaths)

    if (!disposed) {
      if (trigger === "manual") {
        const existing = [...jobs.values()].find(
          (job) =>
            job.state === "running" &&
            job.trigger === "manual" &&
            job.action === input.action &&
            Boolean(job.rootItem) === hasRoot &&
            sameTargets(job, keys),
        )
        if (existing) {
          promote(existing, priorityPaths)
          pump()
          return snapshotOf(existing, true)
        }
      } else if (autoIndex) {
        const running = [...jobs.values()].filter((job) => job.state === "running" && job.action === "index")
        const existing = running.find((job) => Boolean(job.rootItem) === hasRoot && sameTargets(job, keys))
        if (existing) {
          promote(existing, priorityPaths)
          pump()
          return snapshotOf(existing, true)
        }
        if (running.length > 0) {
          const covered = new Set<string>()
          for (const job of running) {
            for (const item of job.items) covered.add(targetKeyOf(item.target))
          }
          const remaining = nonRoot.filter((target) => !covered.has(targetKeyOf(target)))
          if (remaining.length === 0) {
            const first = running.at(0)
            if (first) return snapshotOf(first, true)
          } else {
            nonRoot = remaining
          }
        }
      }
    }

    seq += 1
    const job: Job = {
      id: randomUUID(),
      seq,
      workspaceRoot,
      profile: { ...profile },
      action: input.action,
      trigger,
      state: disposed ? "cancelled" : "running",
      startedAt: now(),
      updatedAt: now(),
      priorityPaths,
      reclaimedBytes: 0,
      removedFiles: 0,
      removedChunks: 0,
      failedCount: 0,
      errors: [],
      items: [],
      ...(hasRoot ? { rootFallbackState: "queued" as RootState } : {}),
      includeRootFallback: hasRoot,
    }
    if (disposed) job.completedAt = now()

    job.items = nonRoot.map((target) => {
      const item = makeItem(job, target, false)
      if (item.lane === "priority") priorityQueue.push(item)
      else backgroundQueue.push(item)
      return item
    })
    if (hasRoot) {
      const rootTarget = makeRootTarget(nonRoot.length > 0 ? nonRoot : allTargets, explicitRoot)
      job.rootItem = makeItem(job, rootTarget, true)
    }
    jobs.set(job.id, job)
    orderJobPriority(job)
    if (disposed) {
      if (hasRoot) job.rootFallbackState = "cancelled"
    } else {
      pump()
      finishJobIfDone(job)
    }
    return snapshotOf(job)
  }

  const cancelJob = (jobId?: string): { ok: boolean; cancelled: number } => {
    let cancelled = 0
    if (jobId !== undefined) {
      const job = jobs.get(jobId)
      if (!job) return { ok: false, cancelled: 0 }
      if (cancelOne(job, "Fleet indexing cancelled")) cancelled = 1
    } else {
      for (const job of [...jobs.values()]) {
        if (job.state !== "running") continue
        if (cancelOne(job, "Fleet indexing cancelled")) cancelled += 1
      }
    }
    sweepQueues()
    scheduleDeferTimer()
    return { ok: true, cancelled }
  }

  const pauseJob = (jobId?: string, relPaths?: string[]): { ok: boolean; paused: number } => {
    if (jobId !== undefined && !jobs.has(jobId)) return { ok: false, paused: 0 }
    const selected = normalizePriorityPaths(relPaths)
    const all = selected.length === 0
    const matches = (rel: string) => all || selected.some((sel) => rel === sel || rel.startsWith(`${sel}/`))
    const interrupted: Item[] = []
    const touched: Job[] = []
    for (const job of jobs.values()) {
      if (job.state !== "running") continue
      if (jobId !== undefined && job.id !== jobId) continue
      let changed = false
      for (const item of job.items) {
        if (item.settled || !matches(item.target.relPath)) continue
        item.paused = true
        item.settled = true
        item.done = true
        interrupted.push(item)
        changed = true
      }
      const root = job.rootItem
      if (root && !root.settled && (all || (root.target.relPath !== "" && matches(root.target.relPath)))) {
        root.paused = true
        root.settled = true
        root.done = true
        job.rootFallbackState = "cancelled"
        interrupted.push(root)
        changed = true
      }
      if (changed) {
        job.updatedAt = now()
        touched.push(job)
      }
    }
    for (const item of interrupted) {
      safeStopReason(item.target, "Paused by user")
      item.ac.abort(new Error("Paused by user"))
    }
    sweepQueues()
    scheduleDeferTimer()
    for (const job of touched) finishJobIfDone(job)
    pump()
    return { ok: true, paused: interrupted.length }
  }

  const pauseTarget = (unitDir: string): void => {
    const dir = path.resolve(unitDir)
    const interrupted: Item[] = []
    const touched: Job[] = []
    for (const job of jobs.values()) {
      if (job.state !== "running") continue
      let changed = false
      for (const item of job.items) {
        if (item.settled || path.resolve(item.target.unitDir) !== dir) continue
        item.paused = true
        item.settled = true
        item.done = true
        interrupted.push(item)
        changed = true
      }
      const root = job.rootItem
      if (root && !root.settled && path.resolve(root.target.unitDir) === dir) {
        root.paused = true
        root.settled = true
        root.done = true
        job.rootFallbackState = "cancelled"
        interrupted.push(root)
        changed = true
      }
      if (changed) {
        job.updatedAt = now()
        touched.push(job)
      }
    }
    for (const item of interrupted) {
      safeStopReason(item.target, "Paused by user")
      item.ac.abort(new Error("Paused by user"))
    }
    for (const job of touched) finishJobIfDone(job)
    sweepQueues()
    scheduleDeferTimer()
    pump()
  }

  const listJobs = (): FleetJobSnapshot[] => {
    pruneJobs()
    const running = [...jobs.values()]
      .filter((job) => job.state === "running")
      .sort((a, b) => b.startedAt - a.startedAt || b.seq - a.seq)
      .slice(0, LIST_JOBS_RUNNING_CAP)
    const finished = [...jobs.values()]
      .filter((job) => job.state !== "running")
      .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || b.seq - a.seq)
      .slice(0, LIST_JOBS_FINISHED_CAP)
    return [...running, ...finished].map((job) => snapshotOf(job))
  }

  const getMaintenanceSnapshot = (): MaintenanceQueueSnapshot => {
    const items: MaintenanceItemSnapshot[] = []
    const seen = new Set<Item>()
    const pushItem = (item: Item, state: "running" | "queued") => {
      if (seen.has(item) || item.settled || item.done || item.kind !== "maint") return
      if (item.job.state !== "running") return
      seen.add(item)
      const kind = item.maintKind ?? maintKindOf(item.job.action) ?? "clean"
      items.push({
        dbPath: item.target.dbPath,
        kind,
        state,
        unitDir: item.target.unitDir,
        ...(item.deferrals > 0 ? { deferrals: item.deferrals } : {}),
      })
    }
    for (const item of activeItems) pushItem(item, "running")
    const running = items.length
    for (const item of priorityQueue) pushItem(item, "queued")
    for (const item of backgroundQueue) pushItem(item, "queued")
    const current = items.at(0)
    return {
      queued: items.length - running,
      running,
      ...(running > 0 && current ? { current: current.dbPath } : {}),
      items,
    }
  }

  const activeMaintenanceCount = (): number => {
    const snap = getMaintenanceSnapshot()
    return snap.queued + snap.running
  }

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    for (const handle of [...handles]) clearTimerFn(handle)
    handles.clear()
    deferTimer = undefined
    deferAt = undefined
    for (const job of [...jobs.values()]) {
      cancelOne(job, "Fleet indexing cancelled")
    }
    priorityQueue.length = 0
    backgroundQueue.length = 0
  }

  if (deps.autoMaintenance && autoEnabled && !disposed) scheduleAuto(autoInitialMs)

  return {
    startJob,
    cancelJob,
    pauseJob,
    pauseTarget,
    listJobs,
    getMaintenanceSnapshot,
    activeMaintenanceCount,
    runAutoMaintenanceOnce,
    dispose,
  }
}
