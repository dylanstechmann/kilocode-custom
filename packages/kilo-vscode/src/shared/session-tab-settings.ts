import type { KiloClient, Session } from "@kilocode/sdk/v2/client"

export const SESSION_TAB_SETTINGS_METADATA_KEY = "kilo.tab_settings"

export interface SessionTabSettings {
  config?: Record<string, unknown>
  settings?: Record<string, unknown>
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cloneSafe(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneSafe)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue
    out[k] = cloneSafe(v)
  }
  return out
}

function sanitizeProviderOverride(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw) || !isRecord(raw.openrouter)) return undefined
  const opts = raw.openrouter.options
  if (!isRecord(opts) || !("provider" in opts)) return undefined
  const routing = opts.provider
  if (routing !== null && !isRecord(routing)) return undefined
  return {
    openrouter: {
      options: {
        provider: routing === null ? null : cloneSafe(routing),
      },
    },
  }
}

function sanitizeMcpOverride(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(name) || !isRecord(entry)) continue
    if (typeof entry.enabled === "boolean") {
      out[name] = { enabled: entry.enabled }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function parseSessionTabSettings(value: unknown): SessionTabSettings | null {
  if (!isRecord(value)) return null
  const result: SessionTabSettings = {}
  if (isRecord(value.config)) {
    const cleaned = cloneSafe(value.config) as Record<string, unknown>
    delete cleaned.indexing
    if ("provider" in cleaned) {
      const sanitized = sanitizeProviderOverride(cleaned.provider)
      if (sanitized) cleaned.provider = sanitized
      else delete cleaned.provider
    }
    if ("mcp" in cleaned) {
      const sanitized = sanitizeMcpOverride(cleaned.mcp)
      if (sanitized) cleaned.mcp = sanitized
      else delete cleaned.mcp
    }
    if (Object.keys(cleaned).length > 0) result.config = cleaned
  }
  if (isRecord(value.settings)) {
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
