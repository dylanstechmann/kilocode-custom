import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import type { SessionIndexingOverride, VectorDatabaseEntry } from "../../types/messages"

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function isDatabaseActiveForTab(
  db: VectorDatabaseEntry,
  override: SessionIndexingOverride | null | undefined,
): boolean {
  if (!override || override.enabled !== true) return false
  if (db.kind === "physical") {
    return override.collectionId === db.id
  }
  if (override.collectionId) return false
  const tabPaths = normalizeIncludePaths(override.includePaths) ?? []
  const dbPaths = normalizeIncludePaths(db.includePaths) ?? []
  if (tabPaths.length !== dbPaths.length) return false
  for (let i = 0; i < tabPaths.length; i++) {
    if (tabPaths[i] !== dbPaths[i]) return false
  }
  if (override.provider && db.provider && override.provider !== db.provider) return false
  if (override.model && db.modelId && override.model !== db.modelId) return false
  if (override.dimension && db.dimension && override.dimension !== db.dimension) return false
  return true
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
    includePaths: db.includePaths,
    watcherMode: db.kind === "physical" ? "manual" : (db.watcherMode ?? base.watcherMode ?? "live"),
    collectionId: db.kind === "physical" ? db.id : null,
  }
}

export function validateMergeSelection(
  databases: VectorDatabaseEntry[],
  selectedIds: string[],
  mode: "virtual" | "physical",
): { ok: boolean; reason?: string } {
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
      reason: "Virtual merges can only combine live folder databases or virtual collections. Switch to Physical Snapshot Copy to merge snapshots.",
    }
  }
  return { ok: true }
}
