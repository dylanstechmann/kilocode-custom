import * as path from "path"
import type { VectorDatabaseEntry } from "../../webview-ui/src/types/messages/extension-messages"
import type { IndexingProvider, IndexingStatus } from "../../webview-ui/src/types/messages/config"

export const VECTOR_DB_CACHE_KEY = "kilo.globe.vectorDatabases.v1"

const VERSION = 2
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
  workspaceDiskBytes: number
  snapshotDiskBytes: number
  externalDiskBytes: number
  reclaimableBytes: number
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

function versionOk(value: unknown): boolean {
  return value === 1 || value === VERSION
}

export function computeVectorDbTotals(databases: readonly unknown[]) {
  const byKey = new Map<string, Record<string, unknown>>()
  for (let i = 0; i < databases.length; i++) {
    const r = rec(databases[i])
    if (!r || r.kind === "virtual") continue
    const dbPath = text(r.dbPath, 4096)
    const key = dbPath ? path.resolve(dbPath) : typeof r.id === "string" ? r.id : `row:${i}`
    if (!byKey.has(key)) byKey.set(key, r)
  }
  let totalDiskBytes = 0
  let workspaceDiskBytes = 0
  let snapshotDiskBytes = 0
  let externalDiskBytes = 0
  let reclaimableBytes = 0
  for (const d of byKey.values()) {
    const size = bytes(d.diskBytes) ?? 0
    totalDiskBytes += size
    if (d.inWorkspace === false) externalDiskBytes += size
    else if (d.kind === "physical") snapshotDiskBytes += size
    else workspaceDiskBytes += size
    if (d.kind === "unit" && d.inWorkspace !== false) reclaimableBytes += bytes(d.reclaimableBytes) ?? 0
  }
  return { totalDiskBytes, workspaceDiskBytes, snapshotDiskBytes, externalDiskBytes, reclaimableBytes }
}

function statusFor(complete: boolean, chunkCount: number, fileCount: number, incompleteFiles?: number): IndexingStatus {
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
    const failed = incompleteFiles && incompleteFiles > 0 ? incompleteFiles : 0
    return {
      state: "Standby",
      message:
        failed > 0
          ? `Partial index (${chunkCount.toLocaleString()} chunks, ${failed.toLocaleString()} failed to embed, resumable)`
          : `Partial index (${chunkCount.toLocaleString()} chunks, resumable)`,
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

type OptionalFields = Pick<
  VectorDatabaseEntry,
  | "watcherMode"
  | "dbName"
  | "dbPath"
  | "cachePath"
  | "sourceIds"
  | "constituentIds"
  | "partialReason"
  | "incompleteFiles"
  | "lastScanError"
  | "hashCacheCount"
  | "reclaimableBytes"
  | "lastCompactedAt"
  | "lastReclaimedBytes"
>

function stringList(value: unknown, maxLen: number): string[] | null {
  return Array.isArray(value) ? paths(value.slice(0, MAX_PATHS), maxLen) : null
}

function optionalStrings(source: Record<string, unknown>): OptionalFields {
  const watcherMode = source.watcherMode === "live" || source.watcherMode === "manual" ? source.watcherMode : undefined
  const dbName = text(source.dbName, 1024) ?? undefined
  const dbPath = text(source.dbPath, 4096) ?? undefined
  const cachePath = text(source.cachePath, 4096) ?? undefined
  const sourceIds = stringList(source.sourceIds, 512)
  const constituentIds = stringList(source.constituentIds, 512)
  return {
    ...(watcherMode ? { watcherMode } : {}),
    ...(dbName !== undefined ? { dbName } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(cachePath !== undefined ? { cachePath } : {}),
    ...(sourceIds && sourceIds.length > 0 ? { sourceIds } : {}),
    ...(constituentIds && constituentIds.length > 0 ? { constituentIds } : {}),
  }
}

function optionalMetrics(source: Record<string, unknown>): OptionalFields {
  const partialReason = text(source.partialReason, 300)?.trim() || undefined
  const lastScanError = text(source.lastScanError, 300)?.trim() || undefined
  const incompleteFiles = count(source.incompleteFiles) ?? undefined
  const hashCacheCount = count(source.hashCacheCount) ?? undefined
  const reclaimableBytes = bytes(source.reclaimableBytes) ?? undefined
  const lastCompactedAt = bytes(source.lastCompactedAt) ?? undefined
  const lastReclaimedBytes = bytes(source.lastReclaimedBytes) ?? undefined
  return {
    ...(partialReason ? { partialReason } : {}),
    ...(lastScanError ? { lastScanError } : {}),
    ...(incompleteFiles !== undefined ? { incompleteFiles } : {}),
    ...(hashCacheCount !== undefined ? { hashCacheCount } : {}),
    ...(reclaimableBytes !== undefined ? { reclaimableBytes } : {}),
    ...(lastCompactedAt !== undefined ? { lastCompactedAt } : {}),
    ...(lastReclaimedBytes !== undefined ? { lastReclaimedBytes } : {}),
  }
}

function db(value: unknown, fallbackUpdatedAt = 0): VectorDatabaseEntry | null {
  const r = rec(value)
  if (!r) return null
  const fields = base(r)
  if (!fields) return null
  const extra = { ...optionalStrings(r), ...optionalMetrics(r) }
  const updatedAt = bytes(r.updatedAt) ?? fallbackUpdatedAt
  const modifiedAt = bytes(r.modifiedAt) ?? updatedAt
  const isWholeWorkspace =
    typeof r.isWholeWorkspace === "boolean"
      ? r.isWholeWorkspace
      : fields.kind === "unit" && fields.includePaths.length === 0
  const inWorkspace = typeof r.inWorkspace === "boolean" ? r.inWorkspace : true
  return {
    ...fields,
    ...extra,
    modifiedAt,
    updatedAt,
    isWholeWorkspace,
    inWorkspace,
    running: false,
    workerLoaded: false,
    status: statusFor(fields.complete, fields.chunkCount, fields.fileCount, extra.incompleteFiles),
  }
}

function list(value: unknown, fallbackUpdatedAt: number): VectorDatabaseEntry[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_DBS).flatMap((item) => {
    const entry = db(item, fallbackUpdatedAt)
    return entry ? [entry] : []
  })
}

function clean(key: string, value: unknown): StoredEntry | null {
  const r = rec(value)
  if (!r || r.root !== key || typeof r.lancedbDirectory !== "string" || !Array.isArray(r.databases)) return null
  if (r.databases.length > MAX_DBS) return null
  const savedAt = typeof r.savedAt === "number" && Number.isFinite(r.savedAt) ? r.savedAt : 0
  const databases = list(r.databases, savedAt)
  if (r.databases.length > 0 && databases.length === 0) return null
  if (JSON.stringify(databases).length > MAX_ROOT_CHARS) return null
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
    if (!raw || !versionOk(raw.version)) return null
    const roots = rec(raw.roots)
    if (!roots || !Object.prototype.hasOwnProperty.call(roots, key)) return null
    const entry = clean(key, roots[key])
    if (!entry) return null
    const totals = computeVectorDbTotals(entry.databases)
    return {
      workspacePath: key,
      lancedbDirectory: entry.lancedbDirectory,
      ...totals,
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
  const savedAt = Date.now()
  const databases = list(input.databases, savedAt)
  if (input.databases.length > 0 && databases.length === 0) return
  const next: StoredEntry = {
    root: key,
    savedAt,
    lancedbDirectory: (text(input.lancedbDirectory) ?? "").slice(0, 4096),
    databases,
  }

  try {
    const raw = rec(store.get(VECTOR_DB_CACHE_KEY))
    const roots = raw && versionOk(raw.version) ? rec(raw.roots) : null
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
      const sizeBytes = JSON.stringify(entry).length
      if (sizeBytes > MAX_ROOT_CHARS || size + sizeBytes > MAX_STATE_CHARS) continue
      kept[entry.root] = entry
      size += sizeBytes
    }
    await store.update(VECTOR_DB_CACHE_KEY, { version: VERSION, roots: kept })
  } catch {
    console.warn("[Kilo New] Failed to persist Globe vector databases cache to globalState")
  }
}
