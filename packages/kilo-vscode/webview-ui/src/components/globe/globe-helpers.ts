import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import { formatIndexingLabel, indexingTone } from "../../context/indexing-utils"
import type { SessionIndexingOverride, VectorDatabaseEntry } from "../../types/messages"

function shortLine(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean
}

type StatusDb = Pick<VectorDatabaseEntry, "running" | "complete" | "chunkCount" | "status"> &
  Partial<Pick<VectorDatabaseEntry, "partialReason">>

function isNonLivePartial(db: StatusDb): boolean {
  return !db.running && db.status.state !== "In Progress" && !db.complete && db.chunkCount > 0
}

function partialPresentation(db: StatusDb, reason: string, message: string): { detail: string; title: string } {
  const detail = shortLine(reason || message || `Partial index (${db.chunkCount.toLocaleString()} chunks, resumable)`)
  const title = reason && message && message !== reason ? `${reason}\n${message}` : reason || message || detail
  return { detail, title }
}

function liveDetail(state: VectorDatabaseEntry["status"]["state"], message: string): { detail?: string } {
  return state === "In Progress" && message ? { detail: shortLine(message) } : {}
}

export function globeStatusPresentation(db: StatusDb): {
  label: string
  tone: "muted" | "warning" | "success" | "error"
  detail?: string
  title?: string
} {
  const message = db.status.message.trim()
  const reason = (db.partialReason ?? "").trim()
  if (db.status.state === "Error") {
    const detail = shortLine(reason || message || "Indexing error")
    return { label: "IDX Error", tone: "error", detail, title: reason || message || detail }
  }
  if (isNonLivePartial(db)) {
    const partial = partialPresentation(db, reason, message)
    return { label: "IDX Partial", tone: "warning", ...partial }
  }
  if (db.complete && db.chunkCount === 0) {
    return { label: "IDX Complete", tone: "success", title: message || "Indexed (0 chunks)" }
  }
  return {
    label: formatIndexingLabel(db.status),
    tone: indexingTone(db.status),
    ...liveDetail(db.status.state, message),
    title: message || undefined,
  }
}

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  return `${(bytes / 1024 ** 4).toFixed(2)} TiB`
}

export function formatDiskBytesTitle(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 bytes (0.00 GB decimal)"
  const rounded = Math.round(bytes)
  return `${rounded.toLocaleString()} bytes · ${formatDiskBytes(rounded)} (${(rounded / 1e9).toFixed(2)} GB decimal)`
}

export function isRootUnitDatabase(
  db: Pick<VectorDatabaseEntry, "kind" | "includePaths" | "isWholeWorkspace" | "inWorkspace">,
): boolean {
  if (db.kind !== "unit" || db.inWorkspace === false) return false
  return db.isWholeWorkspace ?? db.includePaths.length === 0
}

function matchesProfile(db: VectorDatabaseEntry, override: SessionIndexingOverride): boolean {
  if (override.provider && db.provider && override.provider !== db.provider) return false
  if (override.model && db.modelId && override.model !== db.modelId) return false
  if (override.dimension && db.dimension && override.dimension !== db.dimension) return false
  return true
}

export function isDatabaseActiveForTab(
  db: VectorDatabaseEntry,
  override: SessionIndexingOverride | null | undefined,
): boolean {
  if (!override || override.enabled !== true) return false
  if (db.inWorkspace === false) return false
  if (db.kind === "virtual" || db.kind === "physical") {
    return override.collectionId === db.id
  }
  if (override.collectionId) return false
  const tabPaths = normalizeIncludePaths(override.includePaths) ?? []
  const dbPaths = normalizeIncludePaths(db.includePaths) ?? []
  if (tabPaths.length !== dbPaths.length) return false
  for (let i = 0; i < tabPaths.length; i++) {
    if (tabPaths[i] !== dbPaths[i]) return false
  }
  return matchesProfile(db, override)
}

export function buildOverrideForDatabase(
  db: VectorDatabaseEntry,
  existing: SessionIndexingOverride | null | undefined,
): SessionIndexingOverride {
  const base: SessionIndexingOverride = { ...(existing ?? {}) }
  return {
    ...base,
    enabled: true,
    provider: db.provider,
    model: db.modelId || null,
    dimension: db.dimension > 0 ? db.dimension : null,
    includePaths: db.kind === "unit" ? db.includePaths : [],
    watcherMode: db.kind === "physical" ? "manual" : (db.watcherMode ?? base.watcherMode ?? "live"),
    collectionId: db.kind === "unit" ? null : db.id,
  }
}

export function validateMergeSelection(
  databases: VectorDatabaseEntry[],
  selectedIds: string[],
  mode: "virtual" | "physical",
): { ok: boolean; reason?: string } {
  const hasExternal = selectedIds.some((id) => databases.find((d) => d.id === id)?.inWorkspace === false)
  if (hasExternal) {
    return {
      ok: false,
      reason:
        "External workspace databases cannot be merged. Remove databases outside this workspace from the selection.",
    }
  }
  const selected = selectedIds
    .map((id) => databases.find((d) => d.id === id))
    .filter((d): d is VectorDatabaseEntry => Boolean(d))
  if (selected.length < 2) {
    return { ok: false, reason: "Select at least 2 databases to merge." }
  }
  const first = selected[0]!
  for (const item of selected.slice(1)) {
    if (item.provider !== first.provider || item.modelId !== first.modelId || item.dimension !== first.dimension) {
      return {
        ok: false,
        reason: `Incompatible embedding models: "${first.name}" (${first.provider}/${first.modelId}, ${first.dimension}d) vs "${item.name}" (${item.provider}/${item.modelId}, ${item.dimension}d).`,
      }
    }
  }
  if (mode === "virtual" && selected.some((item) => item.kind === "physical")) {
    return {
      ok: false,
      reason:
        "Virtual merges can only combine live folder databases or virtual collections. Switch to Physical Snapshot Copy to merge snapshots.",
    }
  }
  return { ok: true }
}

export interface AutoSlicePreview {
  sourceNames: string[]
  sliceableCount: number
  alreadyIndexedCount: number
}

/**
 * Predicts whether creating a scoped subfolder database in Globe will auto-slice
 * locally from an existing complete matching-profile Whole Workspace or ancestor
 * database without re-embedding via the API.
 */
export function findAutoSlicePreview(input: {
  databases: readonly VectorDatabaseEntry[]
  includePaths: readonly string[]
  provider: string
  modelId: string
  dimension?: number
}): AutoSlicePreview | null {
  const paths = normalizeIncludePaths(input.includePaths) ?? []
  if (paths.length === 0) return null

  const trimmedModel = input.modelId.trim()
  const matchesProfile = (db: VectorDatabaseEntry): boolean => {
    if (db.provider !== input.provider) return false
    if (trimmedModel && db.modelId && db.modelId !== trimmedModel) return false
    if (input.dimension && input.dimension > 0 && db.dimension > 0 && db.dimension !== input.dimension) return false
    return true
  }

  const populatedUnits = input.databases.filter(
    (db) => db.kind === "unit" && db.complete && db.inWorkspace !== false && db.chunkCount > 0 && matchesProfile(db),
  )
  const populatedWholeSources = input.databases.filter(
    (db) =>
      db.kind !== "virtual" &&
      db.inWorkspace !== false &&
      db.includePaths.length === 0 &&
      db.complete &&
      db.chunkCount > 0 &&
      matchesProfile(db),
  )

  const indexedUnitPaths = new Set<string>()
  for (const unit of input.databases) {
    if (
      unit.kind === "unit" &&
      unit.inWorkspace !== false &&
      unit.includePaths.length === 1 &&
      (unit.chunkCount > 0 || unit.complete)
    ) {
      indexedUnitPaths.add(unit.includePaths[0]!)
    }
  }

  let sliceableCount = 0
  let alreadyIndexedCount = 0
  const sourceNames = new Set<string>()

  for (const rel of paths) {
    if (indexedUnitPaths.has(rel)) {
      alreadyIndexedCount += 1
      continue
    }
    // Check closest ancestor unit first (for nested paths like a/b), then whole-workspace source.
    const segments = rel.split("/")
    let matchedSource: VectorDatabaseEntry | undefined
    for (let depth = segments.length - 1; depth >= 1; depth -= 1) {
      const ancestor = segments.slice(0, depth).join("/")
      const ancestorDb = populatedUnits.find((db) => db.includePaths.length === 1 && db.includePaths[0] === ancestor)
      if (ancestorDb) {
        matchedSource = ancestorDb
        break
      }
    }
    if (!matchedSource && populatedWholeSources.length > 0) {
      matchedSource = populatedWholeSources[0]
    }
    if (matchedSource) {
      sliceableCount += 1
      sourceNames.add(matchedSource.name)
    }
  }

  if (sliceableCount === 0) return null
  return {
    sourceNames: [...sourceNames],
    sliceableCount,
    alreadyIndexedCount,
  }
}
