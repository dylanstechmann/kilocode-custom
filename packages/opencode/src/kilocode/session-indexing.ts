import { Effect } from "effect"
import { isFileExtension, normalizeIncludePaths, type IndexingWatcherMode } from "@kilocode/kilo-indexing/config"
import type { EmbedderProvider } from "@kilocode/kilo-indexing/engine"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

export const SESSION_INDEXING_METADATA_KEY = "kilo.indexing"

const PROVIDERS = new Set<EmbedderProvider>([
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
  provider?: EmbedderProvider | null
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

function parseFiniteNumber(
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

function parseTrimmedString(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export function parseSessionIndexing(value: unknown): SessionIndexingOverride | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const result: SessionIndexingOverride = {}
  let hasField = false

  if (raw.enabled !== undefined) {
    if (raw.enabled === null) {
      result.enabled = null
      hasField = true
    } else if (typeof raw.enabled === "boolean") {
      result.enabled = raw.enabled
      hasField = true
    }
  }

  if (raw.provider !== undefined) {
    if (raw.provider === null) {
      result.provider = null
      hasField = true
    } else if (typeof raw.provider === "string" && PROVIDERS.has(raw.provider as EmbedderProvider)) {
      result.provider = raw.provider as EmbedderProvider
      hasField = true
    }
  }

  const model = parseTrimmedString(raw.model)
  if (model !== undefined) {
    result.model = model
    hasField = true
  }

  const dimension = parseFiniteNumber(raw.dimension, { integer: true, min: 1 })
  if (dimension !== undefined) {
    result.dimension = dimension
    hasField = true
  }

  if (raw.includePaths !== undefined) {
    if (raw.includePaths === null) {
      result.includePaths = null
      hasField = true
    } else if (Array.isArray(raw.includePaths)) {
      // Explicit empty array overrides a workspace default includePaths to mean "whole workspace".
      result.includePaths = normalizeIncludePaths(raw.includePaths) ?? []
      hasField = true
    }
  }

  if (raw.watcherMode !== undefined) {
    if (raw.watcherMode === null) {
      result.watcherMode = null
      hasField = true
    } else if (raw.watcherMode === "live" || raw.watcherMode === "manual") {
      result.watcherMode = raw.watcherMode
      hasField = true
    }
  }

  if (raw.vectorStore !== undefined) {
    if (raw.vectorStore === null) {
      result.vectorStore = null
      hasField = true
    } else if (raw.vectorStore === "lancedb" || raw.vectorStore === "qdrant") {
      result.vectorStore = raw.vectorStore
      hasField = true
    }
  }

  const lancedbDirectory = parseTrimmedString(raw.lancedbDirectory)
  if (lancedbDirectory !== undefined) {
    result.lancedbDirectory = lancedbDirectory
    hasField = true
  }

  const qdrantUrl = parseTrimmedString(raw.qdrantUrl)
  if (qdrantUrl !== undefined) {
    result.qdrantUrl = qdrantUrl
    hasField = true
  }

  const openrouterSpecificProvider = parseTrimmedString(raw.openrouterSpecificProvider)
  if (openrouterSpecificProvider !== undefined) {
    result.openrouterSpecificProvider = openrouterSpecificProvider
    hasField = true
  }

  if (raw.fileExtensions !== undefined) {
    if (raw.fileExtensions === null) {
      result.fileExtensions = null
      hasField = true
    } else if (Array.isArray(raw.fileExtensions)) {
      const valid = raw.fileExtensions
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => isFileExtension(item))
        .map((item) => (item.startsWith(".") ? item : `.${item}`))
      result.fileExtensions = [...new Set(valid)].sort()
      hasField = true
    }
  }

  const searchMinScore = parseFiniteNumber(raw.searchMinScore, { min: 0, max: 1 })
  if (searchMinScore !== undefined) {
    result.searchMinScore = searchMinScore
    hasField = true
  }

  const searchMaxResults = parseFiniteNumber(raw.searchMaxResults, { integer: true, min: 1 })
  if (searchMaxResults !== undefined) {
    result.searchMaxResults = searchMaxResults
    hasField = true
  }

  const embeddingBatchSize = parseFiniteNumber(raw.embeddingBatchSize, { integer: true, min: 1 })
  if (embeddingBatchSize !== undefined) {
    result.embeddingBatchSize = embeddingBatchSize
    hasField = true
  }

  const scannerMaxBatchRetries = parseFiniteNumber(raw.scannerMaxBatchRetries, { integer: true, min: 0 })
  if (scannerMaxBatchRetries !== undefined) {
    result.scannerMaxBatchRetries = scannerMaxBatchRetries
    hasField = true
  }

  const scannerBatchConcurrency = parseFiniteNumber(raw.scannerBatchConcurrency, { integer: true, min: 1, max: 32 })
  if (scannerBatchConcurrency !== undefined) {
    result.scannerBatchConcurrency = scannerBatchConcurrency
    hasField = true
  }

  const watcherDebounceMs = parseFiniteNumber(raw.watcherDebounceMs, { integer: true, min: 250, max: 60000 })
  if (watcherDebounceMs !== undefined) {
    result.watcherDebounceMs = watcherDebounceMs
    hasField = true
  }

  const collectionId = parseTrimmedString(raw.collectionId)
  if (collectionId !== undefined) {
    result.collectionId = collectionId
    hasField = true
  }

  return hasField ? result : null
}

export function sessionIndexingFromMetadata(metadata: Record<string, unknown> | undefined): SessionIndexingOverride | null {
  return parseSessionIndexing(metadata?.[SESSION_INDEXING_METADATA_KEY])
}

/**
 * Resolves the effective session indexing override by walking the session's
 * parentID chain via Session.Service so subagents inherit the root
 * conversation's override even across server restarts.
 */
export const resolveSessionIndexing = Effect.fn("SessionIndexing.resolve")(function* (sessionID?: string) {
  if (!sessionID) return null
  const sessions = yield* Session.Service
  const visited = new Set<string>()
  let cursor: string | undefined = sessionID

  for (let depth = 0; cursor && depth < 16; depth += 1) {
    if (visited.has(cursor)) break
    visited.add(cursor)
    const info: Session.Info | undefined = yield* sessions
      .get(SessionID.make(cursor))
      .pipe(Effect.catch(() => Effect.succeed(undefined)))
    if (!info) break
    const parsed = sessionIndexingFromMetadata(info.metadata)
    if (parsed) return parsed
    cursor = info.parentID
  }

  return null
})
