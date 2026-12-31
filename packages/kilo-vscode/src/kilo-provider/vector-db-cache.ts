import * as path from "path"
import type { VectorDatabaseEntry } from "../../webview-ui/src/types/messages/extension-messages"
import type { IndexingProvider, IndexingStatus } from "../../webview-ui/src/types/messages/config"

export const VECTOR_DB_CACHE_KEY = "kilo.globe.vectorDatabases.v1"

const VERSION = 1
const MAX_ROOTS = 16
const MAX_DBS = 512
const MAX_PATHS = 128
const MAX_ROOT_CHARS = 1_000_000
const MAX_STATE_CHARS = 4_000_000

const PROVIDERS: readonly IndexingProvider[] = [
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
]

interface Store {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): PromiseLike<void> | void
}

interface CachedListing {
  workspacePath: string
  lancedbDirectory: string
  totalDiskBytes: number
  databases: VectorDatabaseEntry[]
}

interface StoredEntry {
  root: string
  savedAt: number
  lancedbDirectory: string
  databases: VectorDatabaseEntry[]
}

function rec(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown, max = 4096): string | null {
  return typeof value === "string" && value.length <= max ? value : null
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function bytes(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function statusFor(complete: boolean, chunkCount: number, fileCount: number): IndexingStatus {
  if (complete) {
    return {
      state: "Complete",
      message: `Indexed (${chunkCount.toLocaleString()} chunks)`,
      processedFiles: fileCount,
      totalFiles: fileCount,
      percent: 100,
    }
  }
  if (chunkCount > 0) {
    return {
      state: "Standby",
      message: `Partial index (${chunkCount.toLocaleString()} chunks, resumable)`,
      processedFiles: fileCount,
      totalFiles: fileCount,
      percent: 0,
    }
  }
  return {
    state: "Disabled",
    message: "Not indexed yet.",
    processedFiles: 0,
    totalFiles: 0,
    percent: 0,
  }
}

function kind(value: unknown): VectorDatabaseEntry["kind"] | null {
  return value === "unit" || value === "virtual" || value === "physical" ? value : null
}

function provider(value: unknown): IndexingProvider | null {
  return PROVIDERS.includes(value as IndexingProvider) ? (value as IndexingProvider) : null
}

function paths(value: unknown, maxLen = 1024): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_PATHS) return null
  const out: string[] = []
  for (const item of value) {
    const p = text(item, maxLen)
    if (p == null) return null
    out.push(p)
  }
  return out
}

function base(r: Record<string, unknown>) {
  const id = text(r.id, 512)
  const name = text(r.name, 1024)
  const k = kind(r.kind)
  const workspacePath = text(r.workspacePath)
  const p = provider(r.provider)
  const modelId = text(r.modelId, 1024)
  const dimension = count(r.dimension)
  const diskBytes = bytes(r.diskBytes)
  const chunkCount = count(r.chunkCount)
  const fileCount = count(r.fileCount)
  const includePaths = paths(r.includePaths)
  if (!id || !id.trim() || name == null || workspacePath == null || modelId == null) return null
  if (!k || !p || dimension == null || diskBytes == null) return null
  if (chunkCount == null || fileCount == null || typeof r.complete !== "boolean" || !includePaths) return null
  return {
    id,
    name,
    kind: k,
    workspacePath,
    provider: p,
    modelId,
    dimension,
    diskBytes,
    chunkCount,
    fileCount,
    complete: r.complete,
    includePaths,
  }
}

function optional(
  source: Record<string, unknown>,
): Pick<VectorDatabaseEntry, "watcherMode" | "dbName" | "dbPath" | "cachePath" | "sourceIds"> {
  const watcherMode = source.watcherMode === "live" || source.watcherMode === "manual" ? source.watcherMode : undefined
  const dbName = text(source.dbName, 1024) ?? undefined
  const dbPath = text(source.dbPath, 4096) ?? undefined
  const cachePath = text(source.cachePath, 4096) ?? undefined
  const sourceIds = Array.isArray(source.sourceIds) ? paths(source.sourceIds.slice(0, MAX_PATHS), 512) : null
  return {
    ...(watcherMode ? { watcherMode } : {}),
    ...(dbName !== undefined ? { dbName } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(cachePath !== undefined ? { cachePath } : {}),
    ...(sourceIds && sourceIds.length > 0 ? { sourceIds } : {}),
  }
}

function db(value: unknown): VectorDatabaseEntry | null {
  const r = rec(value)
  if (!r) return null
  const fields = base(r)
  if (!fields) return null
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0
  const modifiedAt = typeof r.modifiedAt === "number" && Number.isFinite(r.modifiedAt) ? r.modifiedAt : updatedAt
  return {
    ...fields,
    ...optional(r),
    modifiedAt,
    running: false,
    status: statusFor(fields.complete, fields.chunkCount, fields.fileCount),
  }
}

function list(value: unknown): VectorDatabaseEntry[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_DBS).flatMap((item) => {
    const entry = db(item)
    return entry ? [entry] : []
  })
}

function clean(key: string, value: unknown): StoredEntry | null {
  const r = rec(value)
  if (!r || r.root !== key || typeof r.lancedbDirectory !== "string" || !Array.isArray(r.databases)) return null
  if (r.databases.length > MAX_DBS) return null
  const databases = list(r.databases)
  if (r.databases.length > 0 && databases.length === 0) return null
  if (JSON.stringify(databases).length > MAX_ROOT_CHARS) return null
  const savedAt = typeof r.savedAt === "number" && Number.isFinite(r.savedAt) ? r.savedAt : 0
  return {
    root: key,
    savedAt,
    lancedbDirectory: r.lancedbDirectory.slice(0, 4096),
    databases,
  }
}

export function readVectorDbCache(store: Store, root: string): CachedListing | null {
  if (!store || typeof root !== "string" || !root.trim()) return null
  const key = path.resolve(root)
  try {
    const raw = rec(store.get(VECTOR_DB_CACHE_KEY))
    if (!raw || raw.version !== VERSION) return null
    const roots = rec(raw.roots)
    if (!roots || !Object.prototype.hasOwnProperty.call(roots, key)) return null
    const entry = clean(key, roots[key])
    if (!entry) return null
    const totalDiskBytes = entry.databases.reduce(
      (sum, item) => (item.kind === "virtual" ? sum : sum + item.diskBytes),
      0,
    )
    return {
      workspacePath: key,
      lancedbDirectory: entry.lancedbDirectory,
      totalDiskBytes,
      databases: entry.databases,
    }
  } catch {
    console.warn("[Kilo New] Failed to read cached Globe vector databases from globalState")
    return null
  }
}

export async function writeVectorDbCache(
  store: Store,
  root: string,
  input: { lancedbDirectory?: unknown; databases?: unknown },
): Promise<void> {
  if (!store || typeof root !== "string" || !root.trim() || !Array.isArray(input.databases)) return
  const key = path.resolve(root)
  const databases = list(input.databases)
  if (input.databases.length > 0 && databases.length === 0) return
  const next: StoredEntry = {
    root: key,
    savedAt: Date.now(),
    lancedbDirectory: (text(input.lancedbDirectory) ?? "").slice(0, 4096),
    databases,
  }

  try {
    const raw = rec(store.get(VECTOR_DB_CACHE_KEY))
    const roots = raw && raw.version === VERSION ? rec(raw.roots) : null
    const others = roots
      ? Object.keys(roots).flatMap((name) => {
          if (name === key) return []
          const entry = clean(name, roots[name])
          return entry ? [entry] : []
        })
      : []
    const ranked = [next, ...others].sort((a, b) => b.savedAt - a.savedAt)
    const kept: Record<string, StoredEntry> = Object.create(null)
    let size = 0
    for (const entry of ranked) {
      if (Object.keys(kept).length >= MAX_ROOTS) break
      const bytes = JSON.stringify(entry).length
      if (bytes > MAX_ROOT_CHARS || size + bytes > MAX_STATE_CHARS) continue
      kept[entry.root] = entry
      size += bytes
    }
    await store.update(VECTOR_DB_CACHE_KEY, { version: VERSION, roots: kept })
  } catch {
    console.warn("[Kilo New] Failed to persist Globe vector databases cache to globalState")
  }
}
