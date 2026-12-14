import { Effect } from "effect"
import type { Config } from "@/config/config"
import { Config as ConfigSvc } from "@/config/config"
import { sanitize as sanitizeMcpName } from "@/kilocode/mcp/tool-id"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"

export const SESSION_TAB_SETTINGS_METADATA_KEY = "kilo.tab_settings"

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "model",
  "small_model",
  "subagent_model",
  "subagent_variant",
  "subagent_variant_overrides",
  "default_agent",
  "agent",
  "compaction",
  "permission",
  "experimental",
  "reasoning_display",
  "terminal_command_display",
  "code_edit_display",
  "mcp_tool_display",
  "share",
  "formatter",
  "lsp",
  "web_search",
  "snapshot",
  "retention",
  "commit_message",
  "watcher",
  "tools",
  "disabled_providers",
  "hide_prompt_training_models",
  "instructions",
  "skills",
  "mcp",
  "sandbox",
  "shared_agent_board",
  "remote_control",
  "command",
  "provider",
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cloneSafe(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneSafe)
  if (!isPlainRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    out[k] = cloneSafe(v)
  }
  return out
}

/**
 * Only allow safe per-tab provider routing options (such as OpenRouter routing
 * preferences) in tab settings; never let per-tab overrides replace stored
 * provider credentials, API keys, baseURLs, or model catalogs.
 */
function sanitizeProviderOverrides(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined
  const openrouter = value.openrouter
  if (!isPlainRecord(openrouter)) return undefined
  const options = openrouter.options
  if (!isPlainRecord(options)) return undefined
  if (!Object.hasOwn(options, "provider")) return undefined
  const routing = options.provider
  if (routing === null) {
    return { openrouter: { options: { provider: null } } }
  }
  if (!isPlainRecord(routing)) return undefined
  return { openrouter: { options: { provider: cloneSafe(routing) } } }
}

/**
 * Only allow per-tab enabled/disabled toggles on MCP entries so tabs can toggle
 * servers independently without rewriting shared commands/secrets.
 */
function sanitizeMcpOverrides(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined
  const out: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(name) || !isPlainRecord(entry)) continue
    if (typeof entry.enabled === "boolean") {
      out[name] = { enabled: entry.enabled }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function parseSessionTabConfig(value: unknown): Partial<Config.Info> | null {
  if (!isPlainRecord(value)) return null
  // Support both `{ config: { ... }, settings?: { ... } }` envelope and direct Partial<Config.Info>.
  const raw = isPlainRecord(value.config) ? value.config : value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_TOP_LEVEL_KEYS.has(key)) continue
    if (entry === undefined) continue
    if (key === "provider") {
      const sanitized = sanitizeProviderOverrides(entry)
      if (sanitized) out.provider = sanitized
      continue
    }
    if (key === "mcp") {
      const sanitized = sanitizeMcpOverrides(entry)
      if (sanitized) out.mcp = sanitized
      continue
    }
    out[key] = cloneSafe(entry)
  }
  return Object.keys(out).length > 0 ? (out as Partial<Config.Info>) : null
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
    if (FORBIDDEN_KEYS.has(key) || value === undefined) continue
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
  return mergeRecords(base as unknown as Record<string, unknown>, override as unknown as Record<string, unknown>) as unknown as Config.Info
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
 * Walks the session's parentID chain (depth <= 16) to find the nearest per-tab
 * settings override so subagents automatically inherit their parent tab's
 * settings (compaction, OpenRouter routing, permissions, etc.).
 */
export const resolveSessionTabConfig = Effect.fn("SessionConfig.resolveTab")(function* (sessionID?: string) {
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
    const parsed = sessionTabConfigFromMetadata(info.metadata)
    if (parsed) return parsed
    cursor = info.parentID
  }

  return null
})

export const resolveSessionConfig = Effect.fn("SessionConfig.resolve")(function* (sessionID?: string) {
  const base = yield* ConfigSvc.Service.use((svc) => svc.get())
  if (!sessionID) return base
  const override = yield* resolveSessionTabConfig(sessionID)
  return mergeSessionTabConfig(base, override)
})
