import { Effect } from "effect"
import { normalizeIncludePaths, type IndexingWatcherMode } from "@kilocode/kilo-indexing/config"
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
  provider?: EmbedderProvider | null
  model?: string | null
  dimension?: number | null
  includePaths?: string[] | null
  watcherMode?: IndexingWatcherMode | null
}

export function parseSessionIndexing(value: unknown): SessionIndexingOverride | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const result: SessionIndexingOverride = {}
  let hasField = false

  if (raw.provider !== undefined) {
    if (raw.provider === null) {
      result.provider = null
      hasField = true
    } else if (typeof raw.provider === "string" && PROVIDERS.has(raw.provider as EmbedderProvider)) {
      result.provider = raw.provider as EmbedderProvider
      hasField = true
    }
  }

  if (raw.model !== undefined) {
    if (raw.model === null) {
      result.model = null
      hasField = true
    } else if (typeof raw.model === "string") {
      const trimmed = raw.model.trim()
      if (trimmed) {
        result.model = trimmed
        hasField = true
      }
    }
  }

  if (raw.dimension !== undefined) {
    if (raw.dimension === null) {
      result.dimension = null
      hasField = true
    } else if (typeof raw.dimension === "number" && Number.isInteger(raw.dimension) && raw.dimension > 0) {
      result.dimension = raw.dimension
      hasField = true
    }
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
