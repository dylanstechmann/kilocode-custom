export const REDACTED_SECRET = "••••••••"

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function withoutKilo(value: unknown) {
  if (!isRecord(value) || !("kilo" in value)) return value
  const copy: { kilo?: unknown } = { ...value }
  delete copy.kilo
  return copy
}

function redactStringMap(value: unknown): unknown {
  if (!isRecord(value)) return value
  let changed = false
  const next: Record<string, unknown> = { ...value }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && v.length > 0 && v !== REDACTED_SECRET) {
      next[k] = REDACTED_SECRET
      changed = true
    }
  }
  return changed ? next : value
}

function redactIndexing(value: unknown): unknown {
  const base = withoutKilo(value)
  if (!isRecord(base)) return base
  let changed = base !== value
  const next: Record<string, unknown> = { ...base }
  for (const [key, entry] of Object.entries(base)) {
    if (!isRecord(entry)) continue
    if (typeof entry.apiKey === "string" && entry.apiKey.length > 0 && entry.apiKey !== REDACTED_SECRET) {
      next[key] = { ...entry, apiKey: REDACTED_SECRET }
      changed = true
    }
  }
  return changed ? next : value
}

function redactProviders(value: unknown): unknown {
  const base = withoutKilo(value)
  if (!isRecord(base)) return base
  let changed = base !== value
  const next: Record<string, unknown> = { ...base }
  for (const [id, entry] of Object.entries(base)) {
    if (!isRecord(entry) || !isRecord(entry.options)) continue
    const options = entry.options
    let optChanged = false
    const nextOptions: Record<string, unknown> = { ...options }
    if (typeof options.apiKey === "string" && options.apiKey.length > 0 && options.apiKey !== REDACTED_SECRET) {
      nextOptions.apiKey = REDACTED_SECRET
      optChanged = true
    }
    const headers = redactStringMap(options.headers)
    if (headers !== options.headers) {
      nextOptions.headers = headers
      optChanged = true
    }
    if (optChanged) {
      next[id] = { ...entry, options: nextOptions }
      changed = true
    }
  }
  return changed ? next : value
}

function redactMcpEntry(entry: unknown): unknown {
  if (!isRecord(entry)) return entry
  let changed = false
  const next: Record<string, unknown> = { ...entry }
  const headers = redactStringMap(entry.headers)
  if (headers !== entry.headers) {
    next.headers = headers
    changed = true
  }
  const environment = redactStringMap(entry.environment)
  if (environment !== entry.environment) {
    next.environment = environment
    changed = true
  }
  if (
    isRecord(entry.oauth) &&
    typeof entry.oauth.clientSecret === "string" &&
    entry.oauth.clientSecret.length > 0 &&
    entry.oauth.clientSecret !== REDACTED_SECRET
  ) {
    next.oauth = { ...entry.oauth, clientSecret: REDACTED_SECRET }
    changed = true
  }
  return changed ? next : entry
}

function redactMcp(value: unknown): unknown {
  if (!isRecord(value)) return value
  let changed = false
  const next: Record<string, unknown> = { ...value }
  for (const [name, entry] of Object.entries(value)) {
    if (name === "servers" && isRecord(entry)) {
      const servers = redactMcp(entry)
      if (servers !== entry) {
        next.servers = servers
        changed = true
      }
      continue
    }
    const redacted = redactMcpEntry(entry)
    if (redacted !== entry) {
      next[name] = redacted
      changed = true
    }
  }
  return changed ? next : value
}

export function publicAccountConfig<
  T extends { provider?: unknown; indexing?: unknown; mcp?: unknown; retargeted_providers?: unknown },
>(config: T): T {
  const provider = redactProviders(config.provider)
  const indexing = redactIndexing(config.indexing)
  const mcp = redactMcp(config.mcp)
  const hasRetargeted = "retargeted_providers" in config
  if (provider === config.provider && indexing === config.indexing && mcp === config.mcp && !hasRetargeted) {
    return config
  }
  const copy: Record<string, unknown> = { ...config, provider, indexing, mcp }
  if (!("provider" in config)) delete copy.provider
  if (!("indexing" in config)) delete copy.indexing
  if (!("mcp" in config)) delete copy.mcp
  delete copy.retargeted_providers
  return copy as T
}

function stripRedactedMap(value: unknown): { value: unknown; strippedAll: boolean } {
  if (!isRecord(value)) return { value, strippedAll: false }
  const keys = Object.keys(value)
  if (keys.length === 0) return { value, strippedAll: false }
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === REDACTED_SECRET) {
      changed = true
      continue
    }
    next[k] = v
  }
  if (!changed) return { value, strippedAll: false }
  return { value: next, strippedAll: Object.keys(next).length === 0 }
}

function stripRedactedIndexing(value: unknown): unknown {
  if (!isRecord(value)) return value
  let changed = false
  const next: Record<string, unknown> = { ...value }
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue
    if (entry.apiKey === REDACTED_SECRET) {
      const copy = { ...entry }
      delete copy.apiKey
      if (Object.keys(copy).length === 0) delete next[key]
      else next[key] = copy
      changed = true
    }
  }
  return changed ? next : value
}

function stripRedactedProviders(value: unknown): unknown {
  if (!isRecord(value)) return value
  let changed = false
  const next: Record<string, unknown> = { ...value }
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry) || !isRecord(entry.options)) continue
    const options = entry.options
    let optChanged = false
    const nextOptions: Record<string, unknown> = { ...options }
    if (options.apiKey === REDACTED_SECRET) {
      delete nextOptions.apiKey
      optChanged = true
    }
    const headers = stripRedactedMap(options.headers)
    if (headers.value !== options.headers) {
      if (headers.strippedAll) delete nextOptions.headers
      else nextOptions.headers = headers.value
      optChanged = true
    }
    if (optChanged) {
      const nextEntry: Record<string, unknown> = { ...entry }
      if (Object.keys(nextOptions).length === 0) delete nextEntry.options
      else nextEntry.options = nextOptions
      if (Object.keys(nextEntry).length === 0) delete next[id]
      else next[id] = nextEntry
      changed = true
    }
  }
  return changed ? next : value
}

function stripRedactedMcpEntry(entry: unknown): { value: unknown; strippedAll: boolean } {
  if (!isRecord(entry)) return { value: entry, strippedAll: false }
  let changed = false
  const next: Record<string, unknown> = { ...entry }
  const headers = stripRedactedMap(entry.headers)
  if (headers.value !== entry.headers) {
    if (headers.strippedAll) delete next.headers
    else next.headers = headers.value
    changed = true
  }
  const environment = stripRedactedMap(entry.environment)
  if (environment.value !== entry.environment) {
    if (environment.strippedAll) delete next.environment
    else next.environment = environment.value
    changed = true
  }
  if (isRecord(entry.oauth) && entry.oauth.clientSecret === REDACTED_SECRET) {
    const nextOauth = { ...entry.oauth }
    delete nextOauth.clientSecret
    if (Object.keys(nextOauth).length === 0) delete next.oauth
    else next.oauth = nextOauth
    changed = true
  }
  if (!changed) return { value: entry, strippedAll: false }
  return { value: next, strippedAll: Object.keys(next).length === 0 }
}

function stripRedactedMcp(value: unknown): unknown {
  if (!isRecord(value)) return value
  let changed = false
  const next: Record<string, unknown> = { ...value }
  for (const [name, entry] of Object.entries(value)) {
    if (name === "servers" && isRecord(entry)) {
      const servers = stripRedactedMcp(entry)
      if (servers !== entry) {
        if (isRecord(servers) && Object.keys(servers).length === 0) delete next.servers
        else next.servers = servers
        changed = true
      }
      continue
    }
    const stripped = stripRedactedMcpEntry(entry)
    if (stripped.value !== entry) {
      if (stripped.strippedAll) delete next[name]
      else next[name] = stripped.value
      changed = true
    }
  }
  return changed ? next : value
}

/**
 * Remove write-only REDACTED_SECRET sentinels from an incoming config patch so
 * untouched masked fields preserve their existing stored secrets on disk while
 * explicit `null` clears or new secret strings still apply normally.
 */
export function stripRedactedSecrets<T>(patch: T): T {
  if (!isRecord(patch)) return patch
  let changed = false
  const next: Record<string, unknown> = { ...patch }
  if ("indexing" in patch) {
    const indexing = stripRedactedIndexing(patch.indexing)
    if (indexing !== patch.indexing) {
      if (isRecord(indexing) && Object.keys(indexing).length === 0) delete next.indexing
      else next.indexing = indexing
      changed = true
    }
  }
  if ("provider" in patch) {
    const provider = stripRedactedProviders(patch.provider)
    if (provider !== patch.provider) {
      if (isRecord(provider) && Object.keys(provider).length === 0) delete next.provider
      else next.provider = provider
      changed = true
    }
  }
  if ("mcp" in patch) {
    const mcp = stripRedactedMcp(patch.mcp)
    if (mcp !== patch.mcp) {
      if (isRecord(mcp) && Object.keys(mcp).length === 0) delete next.mcp
      else next.mcp = mcp
      changed = true
    }
  }
  return changed ? (next as T) : patch
}
