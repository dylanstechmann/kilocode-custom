import type { SessionIndexingOverride, SessionInfo } from "../types/messages"

export type SessionIndexingSelections = Record<string, SessionIndexingOverride | null>

export function getSessionIndexing(
  selections: SessionIndexingSelections,
  sessions: Record<string, SessionInfo>,
  id: string | undefined,
): SessionIndexingOverride | null {
  if (!id) return null
  if (Object.prototype.hasOwnProperty.call(selections, id)) return selections[id] ?? null
  return sessions[id]?.indexing ?? null
}

export function setSessionIndexing(
  selections: SessionIndexingSelections,
  id: string,
  override: SessionIndexingOverride | null,
): SessionIndexingSelections {
  return { ...selections, [id]: override }
}

export function moveSessionIndexing(
  selections: SessionIndexingSelections,
  from: string,
  to: string,
): SessionIndexingSelections {
  if (!Object.prototype.hasOwnProperty.call(selections, from)) return selections
  const next = { ...selections, [to]: selections[from] ?? null }
  delete next[from]
  return next
}

export function getSessionIndexingRequest(
  selections: SessionIndexingSelections,
  id: string | undefined,
): SessionIndexingOverride | null | undefined {
  if (!id || !Object.prototype.hasOwnProperty.call(selections, id)) return undefined
  return selections[id] ?? null
}

export function hasSessionIndexingOverride(override: SessionIndexingOverride | null | undefined): boolean {
  if (!override) return false
  return Boolean(
    (override.enabled !== undefined && override.enabled !== null) ||
      override.provider ||
      override.model !== undefined ||
      override.dimension !== undefined ||
      override.vectorStore !== undefined ||
      override.lancedbDirectory !== undefined ||
      override.qdrantUrl !== undefined ||
      override.openrouterSpecificProvider !== undefined ||
      override.watcherMode !== undefined ||
      override.includePaths !== undefined ||
      override.fileExtensions !== undefined ||
      override.searchMinScore !== undefined ||
      override.searchMaxResults !== undefined ||
      override.embeddingBatchSize !== undefined ||
      override.scannerMaxBatchRetries !== undefined ||
      override.scannerBatchConcurrency !== undefined ||
      override.watcherDebounceMs !== undefined ||
      override.collectionId !== undefined,
  )
}
