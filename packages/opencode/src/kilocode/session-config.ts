import { Effect } from "effect"
import {
  FORBIDDEN_SESSION_TAB_KEYS,
  SESSION_TAB_SETTINGS_METADATA_KEY,
  cloneSafe,
  isPlainRecord,
  sanitizeSessionTabConfigObject,
} from "@opencode-ai/core/kilocode/session-tab-config"
import type { Config } from "@/config/config"
import { Config as ConfigSvc } from "@/config/config"
import { sanitize as sanitizeMcpName } from "@/kilocode/mcp/tool-id"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

export { SESSION_TAB_SETTINGS_METADATA_KEY }

export function parseSessionTabConfig(value: unknown): Partial<Config.Info> | null {
  if (!isPlainRecord(value)) return null
  // Support both `{ config: { ... }, settings?: { ... } }` envelope and direct Partial<Config.Info>.
  const raw = isPlainRecord(value.config) ? value.config : value
  const sanitized = sanitizeSessionTabConfigObject(raw)
  return sanitized ? (sanitized as Partial<Config.Info>) : null
}

export function sessionTabConfigFromMetadata(
  metadata: Record<string, unknown> | undefined,
): Partial<Config.Info> | null {
  return parseSessionTabConfig(metadata?.[SESSION_TAB_SETTINGS_METADATA_KEY])
}

/**
 * Deep-merge a per-tab config override onto a base Config.Info without mutating
 * `base`. Explicit `null` values either clear optional fields (`undefined`) or
 * preserve explicit nullable keys (`threshold_percent`, `context_window`) as
 * `null` so downstream readers know the tab cleared an inherited value.
 */
const NULLABLE_CLEARS = new Set(["threshold_percent", "context_window"])

function mergeRecords(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_SESSION_TAB_KEYS.has(key) || value === undefined) continue
    if (value === null) {
      if (NULLABLE_CLEARS.has(key)) {
        result[key] = null
      } else {
        delete result[key]
      }
      continue
    }
    const existing = result[key]
    if (isPlainRecord(existing) && isPlainRecord(value)) {
      result[key] = mergeRecords(existing, value)
      continue
    }
    result[key] = cloneSafe(value)
  }
  return result
}

export function mergeSessionTabConfig(base: Config.Info, override: Partial<Config.Info> | null): Config.Info {
  if (!override) return base
  return mergeRecords(
    base as unknown as Record<string, unknown>,
    override as unknown as Record<string, unknown>,
  ) as unknown as Config.Info
}

/**
 * Merge a per-tab OpenRouter `options.provider` routing patch onto the base
 * provider routing object, stripping explicit `null` clears and returning
 * `undefined` when cleared or empty.
 */
export function mergeOpenRouterRouting(
  base: unknown,
  patch: unknown,
): Record<string, unknown> | undefined {
  if (patch === null) return undefined
  if (!isPlainRecord(patch)) return isPlainRecord(base) ? (cloneSafe(base) as Record<string, unknown>) : undefined
  const baseObj = isPlainRecord(base) ? (cloneSafe(base) as Record<string, unknown>) : {}
  const merged = mergeRecords(baseObj, patch)
  return Object.keys(merged).length > 0 ? merged : undefined
}

/**
 * Filter out MCP tools belonging to servers disabled in this tab's settings.
 * Shared across direct MCP tool registration, Code Mode catalog description,
 * and Code Mode execution so per-tab MCP toggles work identically in both modes.
 */
export function filterTabMcpTools<T>(
  tools: Record<string, T>,
  tabCfg: Partial<Config.Info> | null | undefined,
): Record<string, T> {
  if (!tabCfg?.mcp) return tools
  const disabledPrefixes = Object.entries(tabCfg.mcp)
    .filter(([, entry]) => entry && typeof entry === "object" && "enabled" in entry && entry.enabled === false)
    .map(([name]) => sanitizeMcpName(name) + "_")
  if (disabledPrefixes.length === 0) return tools
  const out: Record<string, T> = {}
  for (const [key, entry] of Object.entries(tools)) {
    if (disabledPrefixes.some((prefix) => key.startsWith(prefix))) continue
    out[key] = entry
  }
  return out
}

export function sessionTabPermissionRuleset(
  metadata: Record<string, unknown> | undefined,
): Permission.Ruleset {
  const tab = sessionTabConfigFromMetadata(metadata)
  if (!tab?.permission) return []
  return Permission.fromConfig(tab.permission)
}

/**
 * Walks the session's parentID chain (depth <= 16) via Session.Service to find
 * the nearest metadata value extracted by `extract`, so subagents automatically
 * inherit their root conversation's per-tab overrides across server restarts.
 */
export function resolveSessionMetadataChain<T>(
  sessionID: string | undefined,
  extract: (metadata: Record<string, unknown> | undefined) => T | null,
) {
  return Effect.gen(function* () {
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
      const parsed = extract(info.metadata)
      if (parsed) return parsed
      cursor = info.parentID
    }

    return null
  })
}

export const resolveSessionTabConfig = Effect.fn("SessionConfig.resolveTab")(function* (sessionID?: string) {
  return yield* resolveSessionMetadataChain(sessionID, sessionTabConfigFromMetadata)
})

export const resolveSessionConfig = Effect.fn("SessionConfig.resolve")(function* (sessionID?: string) {
  const base = yield* ConfigSvc.Service.use((svc) => svc.get())
  if (!sessionID) return base
  const override = yield* resolveSessionTabConfig(sessionID)
  return mergeSessionTabConfig(base, override)
})
