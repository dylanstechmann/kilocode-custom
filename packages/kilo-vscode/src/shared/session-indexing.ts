import type { KiloClient, Session } from "@kilocode/sdk/v2/client"
import { normalizeIncludePaths, type IndexingWatcherMode } from "@kilocode/kilo-indexing/config"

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
  provider?: SessionIndexingProvider | null
  model?: string | null
  dimension?: number | null
  includePaths?: string[] | null
  watcherMode?: IndexingWatcherMode | null
}

function parseProvider(value: unknown): SessionIndexingProvider | null | undefined {
  if (value === null) return null
  if (typeof value === "string" && PROVIDERS.has(value as SessionIndexingProvider)) {
    return value as SessionIndexingProvider
  }
  return undefined
}

function parseModel(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function parseDimension(value: unknown): number | null | undefined {
  if (value === null) return null
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  return undefined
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

export function parseSessionIndexing(value: unknown): SessionIndexingOverride | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const result: SessionIndexingOverride = {}
  const provider = parseProvider(raw.provider)
  const model = parseModel(raw.model)
  const dimension = parseDimension(raw.dimension)
  const includePaths = parseIncludePaths(raw.includePaths)
  const watcherMode = parseWatcherMode(raw.watcherMode)

  if (provider !== undefined) result.provider = provider
  if (model !== undefined) result.model = model
  if (dimension !== undefined) result.dimension = dimension
  if (includePaths !== undefined) result.includePaths = includePaths
  if (watcherMode !== undefined) result.watcherMode = watcherMode

  return Object.keys(result).length > 0 ? result : null
}

export function compactSessionIndexing(value: SessionIndexingOverride | null): SessionIndexingOverride | null {
  const parsed = parseSessionIndexing(value)
  if (!parsed) return null
  const compacted: SessionIndexingOverride = {}
  if (parsed.provider !== undefined && parsed.provider !== null) compacted.provider = parsed.provider
  if (parsed.model !== undefined && parsed.model !== null) compacted.model = parsed.model
  if (parsed.dimension !== undefined && parsed.dimension !== null) compacted.dimension = parsed.dimension
  if (parsed.includePaths !== undefined && parsed.includePaths !== null) compacted.includePaths = parsed.includePaths
  if (parsed.watcherMode !== undefined && parsed.watcherMode !== null) compacted.watcherMode = parsed.watcherMode
  return Object.keys(compacted).length > 0 ? compacted : null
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
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.dimension === b.dimension &&
    a.watcherMode === b.watcherMode &&
    JSON.stringify(a.includePaths ?? null) === JSON.stringify(b.includePaths ?? null)
  )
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
