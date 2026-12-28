import { isFileExtension } from "./file-extensions"
import type { IndexingWatcherMode } from "./indexing/constants"
import type { EmbedderProvider } from "./indexing/interfaces/manager"

export const SESSION_INDEXING_METADATA_KEY = "kilo.indexing"

export type SessionIndexingProvider = EmbedderProvider

const PROVIDERS = new Set<SessionIndexingProvider>([
  "kilo",
  "openai",
  "ollama",
  "openai-compatible",
  "gemini",
  "mistral",
  "vercel-ai-gateway",
  "bedrock",
  "openrouter",
  "voyage",
])

/**
 * Normalizes workspace-relative subfolder paths for scoped indexing.
 * Rejects absolute paths and `..` escapes, deduplicates, collapses nested
 * children already covered by an ancestor entry, and sorts deterministically.
 */
export function normalizeIncludePaths(paths?: readonly string[] | null): string[] | undefined {
  if (!paths || paths.length === 0) return undefined
  const unique = new Set<string>()
  for (const raw of paths) {
    if (typeof raw !== "string") continue
    const posix = raw.trim().replaceAll("\\", "/")
    if (!posix) continue
    if (posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) continue
    const segments = posix.split("/").filter((seg) => seg.length > 0 && seg !== ".")
    if (segments.length === 0) continue
    if (segments.some((seg) => seg === "..")) continue
    unique.add(segments.join("/"))
  }
  if (unique.size === 0) return undefined
  const sorted = [...unique].sort((a, b) => a.localeCompare(b))
  const collapsed: string[] = []
  for (const item of sorted) {
    if (collapsed.some((parent) => item === parent || item.startsWith(`${parent}/`))) continue
    collapsed.push(item)
  }
  return collapsed.length > 0 ? collapsed : undefined
}

export interface SessionIndexingOverride {
  enabled?: boolean | null
  provider?: SessionIndexingProvider | null
  model?: string | null
  dimension?: number | null
  includePaths?: string[] | null
  watcherMode?: IndexingWatcherMode | null
  vectorStore?: "lancedb" | "qdrant" | null
  openrouterSpecificProvider?: string | null
  fileExtensions?: string[] | null
  searchMinScore?: number | null
  searchMaxResults?: number | null
  embeddingBatchSize?: number | null
  scannerMaxBatchRetries?: number | null
  scannerBatchConcurrency?: number | null
  watcherDebounceMs?: number | null
  collectionId?: string | null
}

function parseProvider(value: unknown): SessionIndexingProvider | null | undefined {
  if (value === null) return null
  if (typeof value === "string" && PROVIDERS.has(value as SessionIndexingProvider)) {
    return value as SessionIndexingProvider
  }
  return undefined
}

function parseTrimmed(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function parseNumber(
  value: unknown,
  opts?: { integer?: boolean; min?: number; max?: number },
): number | null | undefined {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (opts?.integer && !Number.isInteger(value)) return undefined
  if (opts?.min !== undefined && value < opts.min) return undefined
  if (opts?.max !== undefined && value > opts.max) return undefined
  return value
}

function parseIncludePaths(value: unknown): string[] | null | undefined {
  if (value === null) return null
  // Explicit empty array overrides a workspace default includePaths to mean "whole workspace".
  if (Array.isArray(value)) return normalizeIncludePaths(value) ?? []
  return undefined
}

function parseWatcherMode(value: unknown): IndexingWatcherMode | null | undefined {
  if (value === null) return null
  if (value === "live" || value === "manual") return value
  return undefined
}

function parseVectorStore(value: unknown): "lancedb" | "qdrant" | null | undefined {
  if (value === null) return null
  if (value === "lancedb" || value === "qdrant") return value
  return undefined
}

function parseFileExtensions(value: unknown): string[] | null | undefined {
  if (value === null) return null
  if (!Array.isArray(value)) return undefined
  const valid = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => isFileExtension(item))
    .map((item) => (item.startsWith(".") ? item : `.${item}`))
  return [...new Set(valid)].sort()
}

const FIELD_PARSERS: Record<keyof SessionIndexingOverride, (value: unknown) => unknown> = {
  enabled: (value) => (value === null ? null : typeof value === "boolean" ? value : undefined),
  provider: parseProvider,
  model: parseTrimmed,
  dimension: (value) => parseNumber(value, { integer: true, min: 1 }),
  includePaths: parseIncludePaths,
  watcherMode: parseWatcherMode,
  vectorStore: parseVectorStore,
  openrouterSpecificProvider: parseTrimmed,
  fileExtensions: parseFileExtensions,
  searchMinScore: (value) => parseNumber(value, { min: 0, max: 1 }),
  searchMaxResults: (value) => parseNumber(value, { integer: true, min: 1 }),
  embeddingBatchSize: (value) => parseNumber(value, { integer: true, min: 1 }),
  scannerMaxBatchRetries: (value) => parseNumber(value, { integer: true, min: 0 }),
  scannerBatchConcurrency: (value) => parseNumber(value, { integer: true, min: 1, max: 32 }),
  watcherDebounceMs: (value) => parseNumber(value, { integer: true, min: 250, max: 60000 }),
  collectionId: parseTrimmed,
}

const NULL_STRIPPED_KEYS = new Set<string>(["enabled", "provider", "includePaths"])

export function parseSessionIndexing(value: unknown): SessionIndexingOverride | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, parse] of Object.entries(FIELD_PARSERS)) {
    const parsed = parse(raw[key])
    if (parsed !== undefined) result[key] = parsed
  }
  return Object.keys(result).length > 0 ? (result as SessionIndexingOverride) : null
}

/**
 * Compact a SessionIndexingOverride by removing undefined keys while preserving
 * explicit `null` clear sentinels on clearable fields so per-tab clears
 * override inherited workspace/global defaults.
 */
export function compactSessionIndexing(value: SessionIndexingOverride | null): SessionIndexingOverride | null {
  const parsed = parseSessionIndexing(value)
  if (!parsed) return null
  const compacted: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(parsed)) {
    if (item === undefined) continue
    if (item === null && NULL_STRIPPED_KEYS.has(key)) continue
    compacted[key] = item
  }
  return Object.keys(compacted).length > 0 ? (compacted as SessionIndexingOverride) : null
}

export function equalSessionIndexing(
  left: SessionIndexingOverride | null | undefined,
  right: SessionIndexingOverride | null | undefined,
): boolean {
  const a = compactSessionIndexing(left ?? null)
  const b = compactSessionIndexing(right ?? null)
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return JSON.stringify(a) === JSON.stringify(b)
}
