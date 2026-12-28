import type { KiloClient, Session } from "@kilocode/sdk/v2/client"
import {
  SESSION_TAB_SETTINGS_METADATA_KEY,
  cloneSafe,
  isPlainRecord,
  sanitizeSessionTabConfigObject,
} from "@opencode-ai/core/kilocode/session-tab-config"

export { SESSION_TAB_SETTINGS_METADATA_KEY }

export interface SessionTabSettings {
  config?: Record<string, unknown>
  settings?: Record<string, unknown>
}

export function parseSessionTabSettings(value: unknown): SessionTabSettings | null {
  if (!isPlainRecord(value)) return null
  const result: SessionTabSettings = {}
  if (isPlainRecord(value.config)) {
    const sanitized = sanitizeSessionTabConfigObject(value.config)
    if (sanitized) result.config = sanitized
  }
  if (isPlainRecord(value.settings)) {
    const cleaned = cloneSafe(value.settings) as Record<string, unknown>
    if (Object.keys(cleaned).length > 0) result.settings = cleaned
  }
  return result.config || result.settings ? result : null
}

export function sessionTabSettings(metadata: Record<string, unknown> | undefined): SessionTabSettings | null {
  return parseSessionTabSettings(metadata?.[SESSION_TAB_SETTINGS_METADATA_KEY])
}

export function equalSessionTabSettings(
  left: SessionTabSettings | null | undefined,
  right: SessionTabSettings | null | undefined,
): boolean {
  const a = parseSessionTabSettings(left ?? null)
  const b = parseSessionTabSettings(right ?? null)
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

export function withSessionTabSettings(
  metadata: Record<string, unknown> | undefined,
  value: SessionTabSettings | null,
): Record<string, unknown> {
  const next = { ...metadata }
  const parsed = parseSessionTabSettings(value)
  if (parsed === null) {
    delete next[SESSION_TAB_SETTINGS_METADATA_KEY]
    return next
  }
  next[SESSION_TAB_SETTINGS_METADATA_KEY] = parsed
  return next
}

export async function updateSessionTabSettings(input: {
  client: KiloClient
  sessionID: string
  directory: string
  tabSettings: SessionTabSettings | null
}): Promise<Session> {
  const { data: current } = await input.client.session.get(
    { sessionID: input.sessionID, directory: input.directory },
    { throwOnError: true },
  )
  const before = sessionTabSettings(current.metadata)
  const metadata = withSessionTabSettings(current.metadata, input.tabSettings)
  const after = sessionTabSettings(metadata)
  if (equalSessionTabSettings(before, after)) {
    if (after !== null || current.metadata?.[SESSION_TAB_SETTINGS_METADATA_KEY] === undefined) {
      return current
    }
  }
  const { data: updated } = await input.client.session.update(
    { sessionID: input.sessionID, directory: input.directory, metadata },
    { throwOnError: true },
  )
  return updated
}
