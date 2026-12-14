import type { KiloClient, Session } from "@kilocode/sdk/v2/client"
import { isFileExtension, normalizeIncludePaths, type IndexingWatcherMode } from "@kilocode/kilo-indexing/config"

export const SESSION_INDEXING_METADATA_KEY = "kilo.indexing"

export type SessionIndexingProvider =
  | "kilo"
  | "openai"
  | "ollama"
  | "openai-compatible"
  | "gemini"
  | "mistral"
  | "vercel-ai-gateway"
  | "bedrock"
  | "openrouter"
  | "voyage"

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

export interface SessionIndexingOverride {
  enabled?: boolean | null
  provider?: SessionIndexingProvider | null
  model?: string | null
  dimension?: number | null
  includePaths?: string[] | null
  watcherMode?: IndexingWatcherMode | null
  vectorStore?: "lancedb" | "qdrant" | null
  lancedbDirectory?: string | null
  qdrantUrl?: string | null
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
  lancedbDirectory: parseTrimmed,
  qdrantUrl: parseTrimmed,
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

export function compactSessionIndexing(value: SessionIndexingOverride | null): SessionIndexingOverride | null {
  const parsed = parseSessionIndexing(value)
  if (!parsed) return null
  const compacted: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(parsed)) {
    if (item !== undefined && item !== null) compacted[key] = item
  }
  return Object.keys(compacted).length > 0 ? (compacted as SessionIndexingOverride) : null
}

export function sessionIndexing(metadata: Record<string, unknown> | undefined): SessionIndexingOverride | null {
  return compactSessionIndexing(parseSessionIndexing(metadata?.[SESSION_INDEXING_METADATA_KEY]))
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

export function withSessionIndexing(
  metadata: Record<string, unknown> | undefined,
  value: SessionIndexingOverride | null,
): Record<string, unknown> {
  const next = { ...metadata }
  const compacted = compactSessionIndexing(value)
  if (compacted === null) {
    delete next[SESSION_INDEXING_METADATA_KEY]
    return next
  }
  next[SESSION_INDEXING_METADATA_KEY] = compacted
  return next
}

export async function updateSessionIndexing(input: {
  client: KiloClient
  sessionID: string
  directory: string
  indexing: SessionIndexingOverride | null
}): Promise<Session> {
  const { data: current } = await input.client.session.get(
    { sessionID: input.sessionID, directory: input.directory },
    { throwOnError: true },
  )
  const before = sessionIndexing(current.metadata)
  const metadata = withSessionIndexing(current.metadata, input.indexing)
  const after = sessionIndexing(metadata)
  if (equalSessionIndexing(before, after)) {
    if (after !== null || current.metadata?.[SESSION_INDEXING_METADATA_KEY] === undefined) {
      return current
    }
  }
  const { data: updated } = await input.client.session.update(
    { sessionID: input.sessionID, directory: input.directory, metadata },
    { throwOnError: true },
  )
  return updated
}
