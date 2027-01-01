import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import type {
  FleetDatabaseActionInput,
  FleetJobSnapshot,
  MaintenanceItemSnapshot,
  MaintenanceQueueSnapshot,
  VectorDatabaseEntry,
} from "../../types/messages"
import { formatDiskBytes, formatDiskBytesTitle, isRootUnitDatabase } from "./globe-helpers"

export const EMPTY_MAINTENANCE: MaintenanceQueueSnapshot = { queued: 0, running: 0, items: [] }

export const RECLAIMABLE_MIN_BYTES = 16 * 1024 * 1024

const PROVIDER_LABELS: Record<string, string> = {
  kilo: "Kilo",
  openai: "OpenAI",
  ollama: "Ollama",
  "openai-compatible": "OpenAI-Compatible",
  gemini: "Gemini",
  mistral: "Mistral",
  "vercel-ai-gateway": "Vercel AI Gateway",
  bedrock: "AWS Bedrock",
  openrouter: "OpenRouter",
  voyage: "Voyage",
}

const JOB_ACTION_LABELS: Record<FleetJobSnapshot["action"], string> = {
  index: "Index folders",
  rescan: "Rescan folders",
  compact: "Compact folders",
  prune: "Prune folders",
  clean: "Clean & compact folders",
}

const JOB_STATE_LABELS: Record<FleetJobSnapshot["state"], string> = {
  running: "running",
  completed: "completed",
  completed_with_errors: "completed with errors",
  cancelled: "cancelled",
}

const MAINT_VERBS: Record<MaintenanceItemSnapshot["kind"], string> = {
  compact: "compact",
  prune: "prune",
  clean: "clean",
}

const MAINT_ING: Record<MaintenanceItemSnapshot["kind"], string> = {
  compact: "Compacting",
  prune: "Pruning",
  clean: "Cleaning",
}

const ROOT_FALLBACK_LABELS: Record<NonNullable<FleetJobSnapshot["rootFallbackState"]>, string> = {
  queued: "Root fallback: queued (after folders)",
  running: "Root fallback: running",
  completed: "Root fallback: completed",
  cancelled: "Root fallback: cancelled",
  error: "Root fallback: error",
}

function isInvalidRelToken(token: string): boolean {
  if (token.startsWith("/")) return true
  if (/^[A-Za-z]:/.test(token)) return true
  const segments = token.replaceAll("\\", "/").split("/")
  return segments.some((seg) => seg === "..")
}

/**
 * Parses comma-separated workspace-relative folder paths: trims, drops blanks, dedupes/collapses
 * via normalizeIncludePaths (never "."), and reports rejected absolute / ".." / root tokens.
 */
export function parsePriorityPaths(raw: string): { paths: string[]; invalid: string[]; error?: string } {
  const tokens = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  const valid: string[] = []
  const invalid: string[] = []
  for (const token of tokens) {
    if (isInvalidRelToken(token)) {
      invalid.push(token)
      continue
    }
    const normalized = normalizeIncludePaths([token])?.[0]
    if (!normalized) {
      invalid.push(token)
      continue
    }
    valid.push(normalized)
  }
  const paths = normalizeIncludePaths(valid) ?? []
  const error =
    invalid.length > 0
      ? `Invalid folder path(s): ${invalid.map((t) => `"${t}"`).join(", ")}. Use workspace-relative folder paths (never ".", absolute paths, or "..").`
      : undefined
  return error ? { paths, invalid, error } : { paths, invalid }
}

export function resolvePriorityInput(
  text: string | undefined,
  tabIncludePaths: readonly string[],
): { ok: true; priorityPaths?: string[] } | { ok: false; error: string } {
  const raw = text === undefined ? tabIncludePaths.join(", ") : text
  const parsed = parsePriorityPaths(raw)
  if (parsed.error) return { ok: false, error: parsed.error }
  return parsed.paths.length > 0 ? { ok: true, priorityPaths: parsed.paths } : { ok: true }
}

function folderRelPath(db: VectorDatabaseEntry): string | undefined {
  if (db.kind !== "unit" || db.inWorkspace === false || isRootUnitDatabase(db)) return undefined
  return (normalizeIncludePaths(db.includePaths) ?? [])[0]
}

export interface FleetProfileFilter {
  provider?: VectorDatabaseEntry["provider"]
  modelId?: string
  dimension?: number
}

export function normalizeFleetProfile(profile?: FleetProfileFilter | null): FleetProfileFilter | undefined {
  const provider = profile?.provider?.trim()
  const modelId = profile?.modelId?.trim()
  const dimension =
    profile?.dimension !== undefined && Number.isFinite(profile.dimension) && profile.dimension > 0
      ? Math.floor(profile.dimension)
      : undefined
  if (!provider && !modelId && dimension === undefined) return undefined
  return {
    ...(provider ? { provider: provider as VectorDatabaseEntry["provider"] } : {}),
    ...(modelId ? { modelId } : {}),
    ...(dimension !== undefined ? { dimension } : {}),
  }
}

function matchesFleetProfile(db: VectorDatabaseEntry, profile: FleetProfileFilter | undefined): boolean {
  if (!profile) return true
  if (profile.provider && db.provider !== profile.provider) return false
  if (profile.modelId && db.modelId.trim() !== profile.modelId) return false
  if (profile.dimension !== undefined && db.dimension !== profile.dimension) return false
  return true
}

function profileFields(profile: FleetProfileFilter | undefined): Partial<FleetDatabaseActionInput> {
  if (!profile) return {}
  return {
    ...(profile.provider ? { provider: profile.provider } : {}),
    ...(profile.modelId ? { model: profile.modelId } : {}),
    ...(profile.dimension !== undefined ? { dimension: profile.dimension } : {}),
  }
}

/**
 * Workspace-relative folder DB paths that are missing (no matching-profile folder unit DB for a top-level
 * subfolder), incomplete, or in Error state. A folder is covered when any matching row is healthy, so
 * duplicate rows cannot hide a complete DB. With an active profile, rows for other embedding profiles do
 * not cover the folder, and a partial profile only enforces its known/defined fields. Never includes root
 * DB or external DBs, and never ".".
 */
export function missingOrPartialFolderPaths(
  databases: readonly VectorDatabaseEntry[],
  subfolders: readonly string[],
  profile?: FleetProfileFilter | null,
): string[] {
  const filter = normalizeFleetProfile(profile)
  const present = new Set<string>()
  const healthy = new Set<string>()
  for (const db of databases) {
    const rel = folderRelPath(db)
    if (!rel) continue
    present.add(rel)
    if (!matchesFleetProfile(db, filter)) continue
    if (db.complete && db.status.state !== "Error") healthy.add(rel)
  }
  const out = new Set<string>()
  for (const rel of present) {
    if (!healthy.has(rel)) out.add(rel)
  }
  for (const sub of subfolders) {
    const rel = normalizeIncludePaths([sub])?.[0]
    if (rel && !healthy.has(rel)) out.add(rel)
  }
  return Array.from(out).sort((a, b) => a.localeCompare(b))
}

export function fleetIndexMissingInput(
  databases: readonly VectorDatabaseEntry[],
  subfolders: readonly string[],
  priorityPaths?: readonly string[],
  profile?: FleetProfileFilter | null,
): FleetDatabaseActionInput | null {
  const resolved = normalizeFleetProfile(profile)
  const includePaths = missingOrPartialFolderPaths(databases, subfolders, resolved)
  if (includePaths.length === 0) return null
  return {
    action: "index",
    includePaths,
    includeRootFallback: false,
    ...profileFields(resolved),
    ...(priorityPaths && priorityPaths.length > 0 ? { priorityPaths: [...priorityPaths] } : {}),
  }
}

export function fleetIndexAllInput(
  priorityPaths?: readonly string[],
  profile?: FleetProfileFilter | null,
): FleetDatabaseActionInput {
  return {
    action: "index",
    includeRootFallback: false,
    ...profileFields(normalizeFleetProfile(profile)),
    ...(priorityPaths && priorityPaths.length > 0 ? { priorityPaths: [...priorityPaths] } : {}),
  }
}

export function fleetCleanAllInput(profile?: FleetProfileFilter | null): FleetDatabaseActionInput {
  return { action: "clean", ...profileFields(normalizeFleetProfile(profile)) }
}

export function shouldPollFleet(input: {
  databases: readonly VectorDatabaseEntry[]
  fleet?: readonly FleetJobSnapshot[]
  activeMaintenanceCount?: number
  maintenance?: MaintenanceQueueSnapshot
  visibilityState?: string
  hidden?: boolean
}): boolean {
  if (input.hidden === true) return false
  if (input.visibilityState !== undefined && input.visibilityState !== "visible") return false
  if (input.databases.some((db) => db.status.state === "In Progress")) return true
  if ((input.fleet ?? []).some((job) => job.state === "running")) return true
  if ((input.activeMaintenanceCount ?? 0) > 0) return true
  const m = input.maintenance
  if (m && (m.running ?? 0) + (m.queued ?? 0) > 0) return true
  return false
}

export function upsertFleetJob(jobs: readonly FleetJobSnapshot[], job: FleetJobSnapshot): FleetJobSnapshot[] {
  const idx = jobs.findIndex((item) => item.id === job.id)
  if (idx === -1) return [job, ...jobs]
  const next = [...jobs]
  next[idx] = job
  return next
}

export function kindLabelForDatabase(
  db: Pick<VectorDatabaseEntry, "kind" | "includePaths" | "isWholeWorkspace" | "inWorkspace">,
): string {
  if (db.kind === "unit") return isRootUnitDatabase(db) ? "Workspace Root DB" : "Folder DB"
  if (db.kind === "virtual") return "Virtual Collection"
  return "Physical Snapshot"
}

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider
}

export function profilePresentation(db: Pick<VectorDatabaseEntry, "provider" | "modelId" | "dimension">): {
  text: string
  title: string
} {
  const model = db.modelId.trim() || "default"
  const dim = db.dimension > 0 ? `${db.dimension}d` : "auto dimension"
  return {
    text: `${providerLabel(db.provider)} · ${model} (${dim})`,
    title: `${db.provider} / ${model} (${dim})`,
  }
}

export function cardScopePills(db: VectorDatabaseEntry): string[] {
  if (isRootUnitDatabase(db)) return ["Workspace Root"]
  if (db.includePaths.length > 0) return db.includePaths
  if (db.kind === "virtual" && db.inWorkspace !== false) return ["Whole Workspace"]
  return db.workspacePath ? [db.workspacePath] : ["Workspace"]
}

export function formatUtcTimestamp(ts: number | undefined): string | undefined {
  if (ts === undefined || !Number.isFinite(ts) || ts <= 0) return undefined
  return `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`
}

export function reclaimablePill(db: VectorDatabaseEntry): { label: string; title: string } | null {
  const bytes = db.reclaimableBytes
  if (db.kind !== "unit" || db.inWorkspace === false) return null
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < RECLAIMABLE_MIN_BYTES) return null
  const lines = [`Reclaimable disk space: ${formatDiskBytesTitle(bytes)}`]
  const compacted = formatUtcTimestamp(db.lastCompactedAt)
  if (compacted) lines.push(`Last compacted: ${compacted}`)
  if (db.lastReclaimedBytes !== undefined && db.lastReclaimedBytes > 0) {
    lines.push(`Last reclaimed: ${formatDiskBytes(db.lastReclaimedBytes)}`)
  }
  return { label: `~${formatDiskBytes(bytes)} reclaimable`, title: lines.join("\n") }
}

type CardActionKey = "use" | "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete"

const EXTERNAL_TIP = "External workspace database — read-only in Globe (actions and Use in This Tab are disabled)."

const ROOT_TIPS: Record<CardActionKey, string> = {
  use: "Bind the workspace root database to the active tab only (whole-workspace scope override).",
  start:
    "Fan out incremental indexing to all workspace folders in the background without scanning the root fallback database. Active session folders are prioritized.",
  pause: "Pause indexing for the root workspace unit (does not cancel folder fleet jobs; use Cancel Queue for those).",
  rescan:
    "Fan out incremental re-scan to all workspace folders in the background without rebuilding the root fallback database. Prioritizes active session folders.",
  compact:
    "Compact non-root folder databases matching this database's embedding profile in a background job (non-retiring; workers stay live). Root database is not compacted.",
  prune:
    "Prune deleted or stale vector rows and hash cache entries from non-root folder databases matching this profile in a background job (non-retiring; removes stale rows from the index without compacting old files on disk — use Compact or Clean & Compact All to reclaim disk via compaction). Root database is not pruned.",
  clear:
    "Clear only the root fallback database's on-disk vectors and hash cache (both Clear and Delete remove this root DB's files). Folder databases are kept intact.",
  delete:
    "Delete only the root fallback database's on-disk vectors and hash cache (root DB only, not a folder fan-out). Folder databases are kept intact.",
}

const UNIT_TIPS: Record<CardActionKey, string> = {
  use: "Bind this folder database to the active tab via a folder includePaths override.",
  start: "Enqueue background incremental indexing for this folder only (hash-based update; unchanged files skipped).",
  pause: "Pause indexing for this folder database.",
  rescan: "Enqueue background re-scan/sync for this folder only (incremental scan of this folder).",
  compact: "Compact this folder database in a background maintenance job (non-retiring; workers stay live).",
  prune:
    "Prune deleted or stale vector rows and hash cache entries in this folder database in a background maintenance job (non-retiring; removes stale rows from the index without compacting old files on disk — use Compact or Clean & Compact All to reclaim disk via compaction).",
  clear: "Remove this folder database's on-disk vectors and hash cache. Other folder databases are kept intact.",
  delete: "Delete this folder database's on-disk vectors and hash cache. Other folder databases are kept intact.",
}

const VIRTUAL_TIPS: Record<CardActionKey, string> = {
  use: "Bind this saved virtual collection to the active tab via collectionId (uses the collection's member folders).",
  start:
    "Index this collection's configured folders in the background (non-root folders only; includes folders not yet indexed; uses the active workspace embedding profile).",
  pause: "Pause indexing for this collection's member unit directories.",
  rescan:
    "Re-scan this collection's configured folders in the background (non-root folders only; includes folders not yet indexed; uses the active workspace embedding profile).",
  compact:
    "Compact this collection's matching member folder databases in the background (non-retiring; workers stay live).",
  prune:
    "Prune deleted or stale vector rows and hash cache entries in this collection's matching member folder databases in the background (non-retiring; removes stale rows from the index without compacting old files on disk — use Compact or Clean & Compact All to reclaim disk via compaction).",
  clear:
    "Clear on-disk vectors of this collection's member folder databases on disk (collection definition stays; use Delete to remove only the collection).",
  delete:
    "Remove this virtual collection from saved collections only — member folder databases are kept intact on disk.",
}

const PHYSICAL_TIPS: Record<CardActionKey, string> = {
  use: "Bind this physical snapshot to the active tab via collectionId (manual mode; searches snapshot vectors directly).",
  start: "Physical snapshots do not run background indexing scans.",
  pause: "Physical snapshots do not run background indexing scans.",
  rescan: "Physical snapshots do not run background indexing scans.",
  compact: "Compact this physical snapshot directly (vacuum old LanceDB versions synchronously).",
  prune: "Prune deleted/stale rows in this physical snapshot and compact (synchronous).",
  clear: "Delete this physical snapshot's on-disk vector files (source databases are not affected).",
  delete: "Delete this physical snapshot's on-disk files and collection entry (source databases are kept intact).",
}

const VIRTUAL_EMPTY_SCOPE_TIP =
  "This collection has no explicit folder scope (it targets saved source IDs or whole workspace). Use Fleet Controls or folder cards for indexing/maintenance, or use Use in This Tab / Delete here."

/**
 * Whole-workspace or source-ID virtual collections (empty includePaths) cannot safely target
 * member folders via card databaseAction fan-out (backend falls back to the root unit dir or
 * zero targets). Use in This Tab (collectionId rescan) and Delete (collection entry only) stay safe.
 */
export function isVirtualFolderActionBlocked(
  db: Pick<VectorDatabaseEntry, "kind" | "includePaths">,
  action: CardActionKey,
): boolean {
  if (db.kind !== "virtual" || db.includePaths.length !== 0) return false
  return (
    action === "start" ||
    action === "rescan" ||
    action === "compact" ||
    action === "prune" ||
    action === "clear" ||
    action === "pause"
  )
}

export function cardButtonDisabled(db: VectorDatabaseEntry, action: CardActionKey, busy: boolean): boolean {
  if (busy || db.inWorkspace === false) return true
  if (isVirtualFolderActionBlocked(db, action)) return true
  if (isRootUnitDatabase(db) && (action === "compact" || action === "prune")) return false
  if (action === "compact" || action === "clear") return db.diskBytes === 0
  if (action === "prune") return db.chunkCount === 0
  return false
}

export function cardActionTooltip(db: VectorDatabaseEntry, action: CardActionKey): string {
  if (db.inWorkspace === false) return EXTERNAL_TIP
  if (isVirtualFolderActionBlocked(db, action)) return VIRTUAL_EMPTY_SCOPE_TIP
  if (isRootUnitDatabase(db)) return ROOT_TIPS[action]
  if (db.kind === "unit") return UNIT_TIPS[action]
  if (db.kind === "virtual") return VIRTUAL_TIPS[action]
  return PHYSICAL_TIPS[action]
}

export function jobActionLabel(action: FleetJobSnapshot["action"]): string {
  return JOB_ACTION_LABELS[action] ?? action
}

function phaseVerb(phase: "starting" | "scan" | "prune" | "compact"): string {
  if (phase === "scan") return "indexing"
  if (phase === "starting") return "starting"
  if (phase === "prune") return "pruning"
  return "compacting"
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s"
  const secs = Math.floor(ms / 1000)
  if (secs < 1) return "<1s"
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  return `${mins}m ${secs % 60}s`
}

export function jobProgressPercent(job: FleetJobSnapshot): number {
  if (job.totalFolders <= 0) return 100
  return Math.min(100, Math.max(0, Math.round((job.completedFolders / job.totalFolders) * 100)))
}

export function relDisplayLabel(relPath: string): string {
  return relPath === "" ? "Workspace root (fallback)" : relPath
}

function activeTextForJob(job: FleetJobSnapshot): string {
  const activeLabels = job.active.map(
    (item) =>
      `${relDisplayLabel(item.relPath)} (${phaseVerb(item.phase)}${
        item.totalFiles !== undefined && item.totalFiles > 0 ? ` ${item.processedFiles ?? 0}/${item.totalFiles}` : ""
      })`,
  )
  if (activeLabels.length === 0 && job.currentFolder) return `Current: ${job.currentFolder}`
  const shown = activeLabels.slice(0, 3)
  const more = activeLabels.length - shown.length
  return shown.length > 0 ? `${shown.join(", ")}${more > 0 ? ` +${more} more` : ""}` : "No folders currently active"
}

function rootFallbackTextForJob(job: FleetJobSnapshot): string | undefined {
  if (job.rootFallbackState) return ROOT_FALLBACK_LABELS[job.rootFallbackState]
  return job.includeRootFallback ? "Root fallback: enabled" : undefined
}

export interface FleetJobView {
  id: string
  actionLabel: string
  countsText: string
  percent: number
  activeText: string
  queueText: string
  reclaimedText?: string
  failedText?: string
  rootFallbackText?: string
  errors: Array<{ label: string; message: string }>
  errorsMoreText?: string
}

export function jobView(job: FleetJobSnapshot): FleetJobView {
  const shownErrors = job.errors.slice(0, 5)
  const remainingErrors = Math.max(job.failed, job.errors.length) - shownErrors.length
  const rootErrorOnly = job.failed === 0 && (job.rootFallbackState === "error" || job.errors.length > 0)
  const rootFallbackText = rootFallbackTextForJob(job)
  return {
    id: job.id,
    actionLabel: jobActionLabel(job.action),
    countsText: `${job.completedFolders} / ${job.totalFolders} folders`,
    percent: jobProgressPercent(job),
    activeText: activeTextForJob(job),
    queueText: `${job.queuedPriority} priority · ${job.queuedBackground} background queued (${job.activeFolderCount} active folders)`,
    ...(job.reclaimedBytes > 0 ? { reclaimedText: `Reclaimed ${formatDiskBytes(job.reclaimedBytes)}` } : {}),
    ...(job.failed > 0
      ? { failedText: `${job.failed} failed` }
      : rootErrorOnly
        ? { failedText: "Root fallback error" }
        : {}),
    ...(rootFallbackText ? { rootFallbackText } : {}),
    errors: shownErrors.map((e) => ({ label: relDisplayLabel(e.relPath), message: e.message })),
    ...(remainingErrors > 0 ? { errorsMoreText: `+${remainingErrors} more error details` } : {}),
  }
}

export function visibleFinishedJobs(
  jobs: readonly FleetJobSnapshot[],
  dismissedIds: ReadonlySet<string>,
  limit = 3,
): FleetJobSnapshot[] {
  return jobs
    .filter((job) => job.state !== "running" && !dismissedIds.has(job.id))
    .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
    .slice(0, Math.max(0, limit))
}

export function dismissJobId(dismissed: ReadonlySet<string>, id: string, max = 64): Set<string> {
  const next = new Set(dismissed)
  next.delete(id)
  next.add(id)
  const items = Array.from(next)
  return new Set(items.slice(Math.max(0, items.length - Math.max(1, max))))
}

export function finishedJobBanner(job: FleetJobSnapshot): {
  heading: string
  detail: string
  tone: "success" | "warning" | "muted"
} {
  const heading = `${jobActionLabel(job.action)} · ${JOB_STATE_LABELS[job.state] ?? job.state}`
  const parts = [`${job.completedFolders}/${job.totalFolders} folders`]
  if (job.failed > 0) parts.push(`${job.failed} failed`)
  if (job.rootFallbackState === "error") parts.push("root fallback failed")
  if (job.reclaimedBytes > 0) parts.push(`reclaimed ${formatDiskBytes(job.reclaimedBytes)}`)
  parts.push(`took ${formatDurationMs((job.completedAt ?? job.updatedAt) - job.startedAt)}`)
  const tone = job.state === "completed" ? "success" : job.state === "cancelled" ? "muted" : "warning"
  return { heading, detail: parts.join(" · "), tone }
}

export function maintenanceSummary(
  maintenance: MaintenanceQueueSnapshot,
  activeMaintenanceCount: number,
): string | null {
  const running = maintenance.running ?? 0
  const queued = maintenance.queued ?? 0
  if (running === 0 && queued === 0) {
    return activeMaintenanceCount > 0 ? `${activeMaintenanceCount} maintenance task(s) active` : null
  }
  return `${running} maintenance running · ${queued} maintenance queued`
}

function normPathText(value: string | undefined): string {
  return (value ?? "").replaceAll("\\", "/").replace(/\/+$/, "")
}

function maintenanceItemForDb(
  db: VectorDatabaseEntry,
  items: readonly MaintenanceItemSnapshot[],
): MaintenanceItemSnapshot | undefined {
  const dbPath = normPathText(db.dbPath)
  const dir = normPathText(db.workspacePath)
  return items.find((item) => {
    const itemDbPath = normPathText(item.dbPath)
    const itemDir = normPathText(item.unitDir)
    if (dbPath && itemDbPath && itemDbPath === dbPath) return true
    return Boolean(dir && itemDir && itemDir === dir)
  })
}

const FLEET_PHASE_BADGES: Record<"starting" | "scan" | "prune" | "compact", string> = {
  starting: "Fleet: starting",
  scan: "Fleet: indexing",
  prune: "Fleet: pruning",
  compact: "Fleet: compacting",
}

/**
 * Per-card fleet/maintenance activity badges using canonical fields ONLY
 * (fleet[].active[].relPath — never active[].dbPath — and maintenance.items[].dbPath/unitDir).
 */
export function cardActivityBadges(
  db: VectorDatabaseEntry,
  input: { fleet: readonly FleetJobSnapshot[]; maintenance: MaintenanceQueueSnapshot },
): string[] {
  const badges: string[] = []
  for (const job of input.fleet) {
    if (job.state !== "running") continue
    if (isRootUnitDatabase(db)) {
      if (job.active.some((item) => item.relPath === "")) badges.push("Root fallback running")
      else if (job.rootFallbackState === "queued") badges.push("Root fallback queued")
      continue
    }
    const rel = folderRelPath(db)
    if (!rel) continue
    const item = job.active.find((active) => active.relPath === rel)
    if (item) badges.push(FLEET_PHASE_BADGES[item.phase])
  }
  const maint = maintenanceItemForDb(db, input.maintenance.items)
  if (maint) badges.push(maint.state === "running" ? MAINT_ING[maint.kind] : `${MAINT_VERBS[maint.kind]} queued`)
  return Array.from(new Set(badges))
}

export function diskTotalsLine(input: {
  totalDiskBytes: number
  workspaceDiskBytes?: number
  snapshotDiskBytes?: number
  externalDiskBytes?: number
  reclaimableBytes?: number
}): string {
  const parts = [`Total ${formatDiskBytes(input.totalDiskBytes)}`]
  if (input.workspaceDiskBytes !== undefined) parts.push(`Workspace ${formatDiskBytes(input.workspaceDiskBytes)}`)
  if (input.snapshotDiskBytes !== undefined) parts.push(`Snapshots ${formatDiskBytes(input.snapshotDiskBytes)}`)
  if (input.externalDiskBytes !== undefined) parts.push(`External ${formatDiskBytes(input.externalDiskBytes)}`)
  if (input.reclaimableBytes !== undefined) parts.push(`Reclaimable ${formatDiskBytes(input.reclaimableBytes)}`)
  return parts.join(" · ")
}

export function jobProfileText(job: FleetJobSnapshot): string {
  const model = job.profile.modelId.trim() || "default"
  return `${providerLabel(job.profile.provider)} · ${model} (${job.profile.dimension}d)`
}
