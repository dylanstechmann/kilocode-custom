import type { Config, IndexingConfig, SessionIndexingOverride, SessionTabSettings } from "../types/messages"
import { deepMerge, isRecord, stripNulls } from "../utils/config-utils"
import { COMPOSER } from "./session-model-store"

/**
 * Resolve the active tab/session scope ID across surfaces that may or may not
 * mount `LocalTabsProvider` (e.g. VS Code sidebar vs. Agent Manager).
 */
export function resolveActiveTabId(input: {
  currentSessionID?: string
  pendingTabId?: string
  localPendingTabId?: string
  draftSessionID?: string
}): string {
  return input.currentSessionID ?? input.pendingTabId ?? input.localPendingTabId ?? input.draftSessionID ?? COMPOSER
}

/** Resolve a human-readable tab badge label for the active tab/session scope. */
export function resolveTabTitle(tabId: string, sessions: ReadonlyArray<{ id: string; title?: string }>): string {
  const info = sessions.find((item) => item.id === tabId)
  if (info?.title?.trim()) return info.title.trim()
  if (tabId === COMPOSER || /^(?:sidebar-)?pending:/.test(tabId)) return "New Tab"
  return "Current Tab"
}

const OVERRIDE_INDEXING_KEYS = new Set([
  "enabled",
  "provider",
  "model",
  "dimension",
  "vectorStore",
  "lancedbDirectory",
  "qdrantUrl",
  "openrouterSpecificProvider",
  "includePaths",
  "fileExtensions",
  "searchMinScore",
  "searchMaxResults",
  "embeddingBatchSize",
  "scannerMaxBatchRetries",
  "scannerBatchConcurrency",
  "watcherDebounceMs",
  "watcherMode",
  "collectionId",
])

/**
 * Import global/workspace config as initial defaults for a tab while ensuring
 * indexing never auto-enables globally across tabs.
 */
export function sanitizeImportedBaseConfig(base: Config): Config {
  if (!base.indexing) return base
  return {
    ...base,
    indexing: {
      ...base.indexing,
      enabled: false,
    },
  }
}

const DIRECT_INDEXING_KEYS = [
  "model",
  "dimension",
  "includePaths",
  "watcherDebounceMs",
  "watcherMode",
] as const

const DELETABLE_INDEXING_KEYS = [
  "provider",
  "vectorStore",
  "fileExtensions",
  "searchMinScore",
  "searchMaxResults",
  "embeddingBatchSize",
  "scannerMaxBatchRetries",
  "scannerBatchConcurrency",
] as const

const NESTED_INDEXING_KEYS: Array<{
  source: "lancedbDirectory" | "qdrantUrl" | "openrouterSpecificProvider"
  group: "lancedb" | "qdrant" | "openrouter"
  prop: string
}> = [
  { source: "lancedbDirectory", group: "lancedb", prop: "directory" },
  { source: "qdrantUrl", group: "qdrant", prop: "url" },
  { source: "openrouterSpecificProvider", group: "openrouter", prop: "specificProvider" },
]

/** Overlay a tab's SessionIndexingOverride onto an imported IndexingConfig. */
export function applyIndexingOverrideToConfig(
  baseIndexing: IndexingConfig | undefined,
  override: SessionIndexingOverride | null | undefined,
): IndexingConfig {
  const next: Record<string, unknown> = {
    ...(baseIndexing ?? {}),
    enabled: override?.enabled === true,
  }
  if (!override) return next as IndexingConfig

  for (const key of DIRECT_INDEXING_KEYS) {
    const value = override[key]
    if (value === undefined) continue
    if (value === null) delete next[key]
    else next[key] = value
  }
  for (const key of DELETABLE_INDEXING_KEYS) {
    const value = override[key]
    if (value === undefined) continue
    if (value === null) delete next[key]
    else next[key] = value
  }
  for (const { source, group, prop } of NESTED_INDEXING_KEYS) {
    const value = override[source]
    if (value === undefined) continue
    const prev = isRecord(next[group]) ? (next[group] as Record<string, unknown>) : {}
    next[group] = { ...prev, [prop]: value ?? undefined }
  }

  return next as IndexingConfig
}

/**
 * Compute the effective visible Config for a single tab by layering:
 *   sanitized global/workspace base -> saved per-tab overrides -> unsaved per-tab draft -> per-tab indexing override
 */
export function resolveTabConfig(input: {
  base: Config
  saved?: Partial<Config>
  draft?: Partial<Config>
  indexingOverride?: SessionIndexingOverride | null
}): Config {
  let merged = sanitizeImportedBaseConfig(input.base)
  if (input.saved && Object.keys(input.saved).length > 0) {
    merged = stripNulls(deepMerge(merged, input.saved))
  }
  if (input.draft && Object.keys(input.draft).length > 0) {
    merged = stripNulls(deepMerge(merged, input.draft))
  }
  if (input.base.indexing || input.indexingOverride) {
    merged = {
      ...merged,
      indexing: applyIndexingOverrideToConfig(merged.indexing, input.indexingOverride),
    }
  }
  return merged
}

/**
 * Merge a staged draft into persisted per-tab settings, preserving explicit `null` clears
 * so the backend can distinguish "cleared in this tab" from "inherit global default".
 */
export function mergeTabSettingsPatch(
  saved: SessionTabSettings | null | undefined,
  configDraft: Partial<Config> | undefined,
  settingsDraft: Record<string, unknown> | undefined,
): SessionTabSettings | null {
  const prevConfig = saved?.config ?? {}
  const prevSettings = saved?.settings ?? {}

  const nextConfig =
    configDraft && Object.keys(configDraft).length > 0
      ? (deepMerge(prevConfig as Config, configDraft) as Partial<Config>)
      : prevConfig

  const nextSettings =
    settingsDraft && Object.keys(settingsDraft).length > 0
      ? { ...prevSettings, ...settingsDraft }
      : prevSettings

  const cleanedSettings: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(nextSettings)) {
    if (value !== undefined) cleanedSettings[key] = value
  }

  // Strip indexing from tab config (indexing lives in dedicated SessionIndexingOverride metadata)
  const cleanedConfig: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(nextConfig)) {
    if (key === "indexing" || value === undefined) continue
    cleanedConfig[key] = value
  }

  const result: SessionTabSettings = {}
  if (Object.keys(cleanedConfig).length > 0) result.config = cleanedConfig as Partial<Config>
  if (Object.keys(cleanedSettings).length > 0) result.settings = cleanedSettings
  return result.config || result.settings ? result : null
}

const TRIMMED_OVERRIDE_KEYS = new Set(["model", "lancedbDirectory", "qdrantUrl", "openrouterSpecificProvider", "collectionId"])
const INT_OVERRIDE_KEYS = new Set([
  "dimension",
  "searchMaxResults",
  "embeddingBatchSize",
  "scannerMaxBatchRetries",
  "scannerBatchConcurrency",
  "watcherDebounceMs",
])
const ARRAY_OVERRIDE_KEYS = new Set(["includePaths", "fileExtensions"])

const NULL_STRIPPED_OVERRIDE_KEYS = new Set(["enabled", "provider", "includePaths"])

function compactTypedValue(key: string, value: unknown): unknown {
  if (TRIMMED_OVERRIDE_KEYS.has(key)) return typeof value === "string" && value.trim() ? value.trim() : undefined
  if (INT_OVERRIDE_KEYS.has(key)) return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
  if (key === "searchMinScore") return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
  if (ARRAY_OVERRIDE_KEYS.has(key)) return Array.isArray(value) ? value : undefined
  return value
}

function compactOverrideEntry(key: string, value: unknown): unknown {
  if (key === "enabled") return typeof value === "boolean" ? value : undefined
  if (value === undefined || isRecord(value)) return undefined
  if (value === null) return NULL_STRIPPED_OVERRIDE_KEYS.has(key) ? undefined : null
  return compactTypedValue(key, value)
}

/** Compact a SessionIndexingOverride by removing undefined keys while keeping explicit nulls and booleans. */
export function compactIndexingOverride(next: SessionIndexingOverride): SessionIndexingOverride | null {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(next)) {
    if (!OVERRIDE_INDEXING_KEYS.has(key)) continue
    const compacted = compactOverrideEntry(key, value)
    if (compacted !== undefined) result[key] = compacted
  }
  return Object.keys(result).length > 0 ? (result as SessionIndexingOverride) : null
}

export type IndexingProfileField = "provider" | "model" | "dimension" | "fileExtensions"

export interface IndexingProfileMismatch {
  fields: IndexingProfileField[]
  /** Short human summary of what this tab uses compared with the imported defaults. */
  tab: string
  base: string
}

function sameList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  const norm = (list: readonly string[] | undefined) =>
    (list ?? []).map((item) => item.trim().toLowerCase().replace(/^\.?/, ".")).sort().join("\0")
  return norm(left) === norm(right)
}

function describeProfile(source: {
  provider?: string | null
  model?: string | null
  dimension?: number | null
  fileExtensions?: readonly string[] | null
}): string {
  const parts = [`${source.provider ?? "default provider"} ${source.model || "default model"}`]
  if (source.dimension) parts.push(`${source.dimension}d`)
  parts.push(source.fileExtensions?.length ? `${source.fileExtensions.length} file types` : "built-in file types")
  return parts.join(", ")
}

function differingProfileFields(base: IndexingConfig, override: SessionIndexingOverride): IndexingProfileField[] {
  const checks: Array<[IndexingProfileField, boolean]> = [
    ["provider", Boolean(override.provider && base.provider && override.provider !== base.provider)],
    ["model", Boolean(override.model && base.model && override.model !== base.model)],
    ["dimension", Boolean(override.dimension && base.dimension && override.dimension !== base.dimension)],
    [
      "fileExtensions",
      Array.isArray(override.fileExtensions) &&
        Boolean(base.fileExtensions) &&
        !sameList(override.fileExtensions, base.fileExtensions),
    ],
  ]
  return checks.filter(([, differs]) => differs).map(([field]) => field)
}

/**
 * Detects a tab whose saved embedding settings differ from the imported defaults. Two tabs with
 * different embedding profiles build separate databases for the same folder, so this is surfaced
 * in the UI with a one-click way back to the defaults.
 */
export function indexingProfileMismatch(
  base: IndexingConfig | undefined,
  override: SessionIndexingOverride | null | undefined,
): IndexingProfileMismatch | null {
  if (!base || !override) return null
  const fields = differingProfileFields(base, override)
  if (fields.length === 0) return null
  return {
    fields,
    tab: describeProfile({
      provider: override.provider ?? base.provider,
      model: override.model || base.model,
      dimension: override.dimension || base.dimension,
      fileExtensions: override.fileExtensions ?? base.fileExtensions,
    }),
    base: describeProfile(base),
  }
}

/** Patch that removes every embedding-profile override so the tab inherits the defaults again (keeps folders). */
export function inheritDefaultIndexingProfilePatch(): Partial<SessionIndexingOverride> {
  return { provider: undefined, model: undefined, dimension: undefined, fileExtensions: undefined }
}
