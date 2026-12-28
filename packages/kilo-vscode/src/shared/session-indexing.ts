import type { KiloClient, Session } from "@kilocode/sdk/v2/client"
import {
  SESSION_INDEXING_METADATA_KEY,
  compactSessionIndexing,
  equalSessionIndexing,
  parseSessionIndexing,
  type SessionIndexingOverride,
  type SessionIndexingProvider,
} from "@kilocode/kilo-indexing/config"

export {
  SESSION_INDEXING_METADATA_KEY,
  compactSessionIndexing,
  equalSessionIndexing,
  parseSessionIndexing,
  type SessionIndexingOverride,
  type SessionIndexingProvider,
}

export function sessionIndexing(metadata: Record<string, unknown> | undefined): SessionIndexingOverride | null {
  return compactSessionIndexing(parseSessionIndexing(metadata?.[SESSION_INDEXING_METADATA_KEY]))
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
