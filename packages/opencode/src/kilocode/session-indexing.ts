import { Effect } from "effect"
import {
  SESSION_INDEXING_METADATA_KEY,
  compactSessionIndexing,
  equalSessionIndexing,
  parseSessionIndexing,
  type SessionIndexingOverride,
} from "@kilocode/kilo-indexing/config"
import { resolveSessionMetadataChain } from "./session-config"

export {
  SESSION_INDEXING_METADATA_KEY,
  compactSessionIndexing,
  equalSessionIndexing,
  parseSessionIndexing,
  type SessionIndexingOverride,
}

export function sessionIndexingFromMetadata(
  metadata: Record<string, unknown> | undefined,
): SessionIndexingOverride | null {
  return parseSessionIndexing(metadata?.[SESSION_INDEXING_METADATA_KEY])
}

/**
 * Resolves the effective session indexing override by walking the session's
 * parentID chain via Session.Service so subagents inherit the root
 * conversation's override even across server restarts.
 */
export const resolveSessionIndexing = Effect.fn("SessionIndexing.resolve")(function* (sessionID?: string) {
  return yield* resolveSessionMetadataChain(sessionID, sessionIndexingFromMetadata)
})
