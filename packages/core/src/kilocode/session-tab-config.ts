export const SESSION_TAB_SETTINGS_METADATA_KEY = "kilo.tab_settings"

export const FORBIDDEN_SESSION_TAB_KEYS = new Set(["__proto__", "constructor", "prototype"])

export const ALLOWED_SESSION_TAB_CONFIG_KEYS = new Set([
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

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function cloneSafe(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneSafe)
  if (!isPlainRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_SESSION_TAB_KEYS.has(k) || v === undefined) continue
    out[k] = cloneSafe(v)
  }
  return out
}

/**
 * Only allow safe per-tab provider routing options (such as OpenRouter routing
 * preferences) in tab settings; never let per-tab overrides replace stored
 * provider credentials, API keys, baseURLs, or model catalogs.
 */
export function sanitizeSessionTabProviderOverride(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined
  const openrouter = value.openrouter
  if (!isPlainRecord(openrouter)) return undefined
  const options = openrouter.options
  if (!isPlainRecord(options) || !Object.hasOwn(options, "provider")) return undefined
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
export function sanitizeSessionTabMcpOverride(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined
  const out: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (FORBIDDEN_SESSION_TAB_KEYS.has(name) || !isPlainRecord(entry)) continue
    if (typeof entry.enabled === "boolean") {
      out[name] = { enabled: entry.enabled }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function sanitizeSessionTabConfigObject(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (FORBIDDEN_SESSION_TAB_KEYS.has(key) || !ALLOWED_SESSION_TAB_CONFIG_KEYS.has(key)) continue
    if (entry === undefined) continue
    if (key === "provider") {
      const sanitized = sanitizeSessionTabProviderOverride(entry)
      if (sanitized) out.provider = sanitized
      continue
    }
    if (key === "mcp") {
      const sanitized = sanitizeSessionTabMcpOverride(entry)
      if (sanitized) out.mcp = sanitized
      continue
    }
    out[key] = cloneSafe(entry)
  }
  return Object.keys(out).length > 0 ? out : undefined
}
