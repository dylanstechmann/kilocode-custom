import { createHash, randomUUID } from "crypto"
import fs from "fs/promises"
import path from "path"
import { v5 as uuidv5 } from "uuid"
import { normalizeFileExtensions, normalizeIncludePaths, type IndexingWatcherMode } from "../../config"
import { FileIgnore } from "../../file/ignore"
import { Log } from "../../util/log"
import { LANCEDB_CLEANUP_RETENTION_MS, QDRANT_CODE_BLOCK_NAMESPACE } from "../constants"
import { computeCacheFilename } from "../cache-manager"
import { getEmbeddingProfileKey, type EmbeddingProfile } from "../embedding-profile"
import type { EmbedderProvider } from "../interfaces/manager"
import type { MaintainTablesResult } from "../interfaces/vector-store"
import { loadIgnore } from "../shared/load-ignore"
import { loadLanceDB } from "./lancedb-loader"
import { canonicalDbPath, computeLanceDBName, withNativeLock } from "./lancedb-vector-store"
import { getDirectorySize, measureDirectorySizeBytes } from "./directory-size"
import { findStaleCacheKeys, findStaleVectorPaths } from "./stale-paths"

export { getDirectorySize, measureDirectorySizeBytes } from "./directory-size"
export { findStaleCacheKeys, findStaleVectorPaths } from "./stale-paths"

const log = Log.create({ service: "vector-db-manager" })
const COLLECTIONS_FILE = "collections.json"
const MAINTENANCE_HISTORY_FILE = "vector-db-maintenance.json"
const MAX_MAINTENANCE_RECORDS = 512
const STREAM_WRITE_BATCH_SIZE = 1_000
const DELETE_PATH_CHUNK_SIZE = 200
const SAFE_DB_NAME_RE = /^[A-Za-z0-9._-]+$/

export function isSafeDbName(dbName: string): boolean {
  const trimmed = dbName.trim()
  if (!trimmed || trimmed === "." || trimmed === "..") return false
  if (trimmed.includes("..")) return false
  return SAFE_DB_NAME_RE.test(trimmed)
}

function resolveContainedDbPath(lancedbDirectory: string, dbName: string): string | undefined {
  if (!isSafeDbName(dbName)) return undefined
  const base = path.resolve(lancedbDirectory)
  const resolved = path.resolve(base, dbName)
  const rel = path.relative(base, resolved)
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return undefined
  }
  return resolved
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

async function writeAtomicJson(filePath: string, data: unknown, pretty = false): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmp, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), "utf-8")
    await fs.rename(tmp, filePath)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

async function finalizeVectorDatabaseTables(input: {
  dstDb: any
  dstTable: any
  profile: EmbeddingProfile
  workspacePath: string
  markComplete: boolean
}): Promise<void> {
  let table = input.dstTable
  if (!table) {
    table = await input.dstDb.createTable("vector", [
      {
        id: "sample",
        vector: new Array(input.profile.dimension).fill(0),
        filePath: "sample",
        fileHash: "sample",
        codeChunk: "sample",
        startLine: 0,
        endLine: 0,
      },
    ])
    await table.delete("id = 'sample'")
  }

  await input.dstDb.createTable("metadata", [
    { key: "index_schema", value: "2" },
    { key: "vector_size", value: String(input.profile.dimension) },
    { key: "embedding_provider", value: input.profile.provider },
    { key: "embedding_model_id", value: input.profile.modelId },
    { key: "embedding_dimension", value: String(input.profile.dimension) },
    { key: "workspace_path", value: input.workspacePath },
    { key: "indexing_complete", value: input.markComplete ? "true" : "false" },
  ])

  await table.optimize({ cleanupOlderThan: new Date(), deleteUnverified: false })
}

export type VectorDatabaseKind = "unit" | "virtual" | "physical"

export interface VectorDatabaseCollection {
  id: string
  name: string
  workspacePath: string
  kind: "virtual" | "physical"
  /** Workspace-relative subfolder paths ([] = whole workspace). */
  includePaths: string[]
  /** Directory name inside lancedb/ when kind === "physical". */
  dbName?: string
  /** Source database IDs when created by merging existing databases (sources remain untouched). */
  sourceIds?: string[]
  provider: EmbedderProvider
  modelId: string
  dimension: number
  watcherMode?: IndexingWatcherMode
  createdAt: number
  updatedAt: number
}

export interface VectorDatabaseInfo {
  id: string
  name: string
  kind: VectorDatabaseKind
  workspacePath: string
  /** Workspace-relative subfolders ([] = whole workspace). */
  includePaths: string[]
  /** True when the database maps to the entire workspace root. */
  isWholeWorkspace: boolean
  dbName?: string
  dbPath?: string
  cachePath?: string
  provider: EmbedderProvider
  modelId: string
  dimension: number
  complete: boolean
  chunkCount: number
  fileCount: number
  diskBytes: number
  updatedAt: number
  watcherMode?: IndexingWatcherMode
  sourceIds?: string[]
  /** True when this database belongs to the requested workspacePath (or matches its subfolders). */
  inWorkspace: boolean
  incompleteFiles?: number
  lastScanError?: string
  /** Hash-cache JSON entry count from the profile-matched cache file only. */
  hashCacheCount?: number
  /** Bytes on disk not attributable to live table fragments (reclaimable by compaction). */
  reclaimableBytes?: number
  lastCompactedAt?: number
  lastReclaimedBytes?: number
  /** IDs of matched member databases for a virtual collection. */
  constituentIds?: string[]
}

export interface CompactDatabaseResult {
  beforeBytes: number
  afterBytes: number
  reclaimedBytes: number
}

export interface PruneDatabaseResult {
  removedFiles: number
  removedChunks: number
  beforeBytes: number
  afterBytes: number
  reclaimedBytes: number
}

export interface ExtractSubfolderResult {
  targetDbName: string
  targetDbPath: string
  targetCachePath: string
  extractedFiles: number
  extractedChunks: number
  skippedIgnoredFiles: number
  diskBytes: number
}

export interface AutoSliceSubfolderResult {
  sliced: boolean
  reason: "sliced" | "target_exists" | "no_source" | "empty_slice" | "incomplete_source" | "live_unit"
  sourceId?: string
  sourceName?: string
  sourceComplete?: boolean
  extractedFiles: number
  extractedChunks: number
  skippedIgnoredFiles: number
  diskBytes: number
}

const inFlightAutoSlices = new Map<string, Promise<AutoSliceSubfolderResult>>()

export class AutoSliceTargetInUseError extends Error {
  constructor(readonly targetDbPath: string) {
    super("Auto-slice target database is in use by a live unit")
    this.name = "AutoSliceTargetInUseError"
  }
}

export interface MergeSourceDescriptor {
  id: string
  kind: VectorDatabaseKind
  workspacePath: string
  includePaths: string[]
  dbPath?: string
  cachePath?: string
  provider: EmbedderProvider
  modelId: string
  dimension: number
  /** For physical sources: unitDir root that stored filePath values are relative to. */
  unitDir?: string
}

export interface MergeDatabaseResult {
  collection: VectorDatabaseCollection
  mergedChunks: number
  mergedFiles: number
  diskBytes: number
}

function escapeSql(value: string): string {
  return value.replace(/'/g, "''")
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  return cleaned || "merged"
}

function isValidProvider(value: unknown): value is EmbedderProvider {
  return (
    value === "kilo" ||
    value === "openai" ||
    value === "ollama" ||
    value === "openai-compatible" ||
    value === "gemini" ||
    value === "mistral" ||
    value === "vercel-ai-gateway" ||
    value === "bedrock" ||
    value === "openrouter" ||
    value === "voyage"
  )
}

export function maintenanceHistoryPath(cacheDirectory: string): string {
  return path.join(path.resolve(cacheDirectory), MAINTENANCE_HISTORY_FILE)
}

export type MaintenanceHistoryEntry = {
  lastCompactedAt?: number
  lastPrunedAt?: number
  lastReclaimedBytes?: number
  updatedAt: number
}

export type MaintenanceHistoryPatch = {
  lastCompactedAt?: number
  lastPrunedAt?: number
  lastReclaimedBytes?: number
}

export type MaintenanceHistoryFile = {
  version: 1
  entries: Record<string, MaintenanceHistoryEntry>
}

const historyReadCache = new Map<string, { stamp: string; data: MaintenanceHistoryFile }>()
let maintenanceWriteChain: Promise<void> = Promise.resolve()

function emptyMaintenanceHistory(): MaintenanceHistoryFile {
  return { version: 1, entries: {} }
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

async function readMaintenanceHistoryFresh(file: string): Promise<MaintenanceHistoryFile> {
  try {
    const raw = await fs.readFile(file, "utf-8")
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    ) {
      return emptyMaintenanceHistory()
    }
    const entries: Record<string, MaintenanceHistoryEntry> = {}
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue
      const rec = value as Record<string, unknown>
      entries[path.resolve(key)] = {
        ...(finiteOrUndefined(rec.lastCompactedAt) !== undefined
          ? { lastCompactedAt: rec.lastCompactedAt as number }
          : {}),
        ...(finiteOrUndefined(rec.lastPrunedAt) !== undefined ? { lastPrunedAt: rec.lastPrunedAt as number } : {}),
        ...(finiteOrUndefined(rec.lastReclaimedBytes) !== undefined
          ? { lastReclaimedBytes: Math.max(0, rec.lastReclaimedBytes as number) }
          : {}),
        updatedAt: finiteOrUndefined(rec.updatedAt) ?? 0,
      }
    }
    return { version: 1, entries }
  } catch {
    return emptyMaintenanceHistory()
  }
}

/**
 * Reads `vector-db-maintenance.json` from `cacheDirectory` (cached by file stat stamp so unchanged polls never re-parse).
 */
export async function readMaintenanceHistory(cacheDirectory: string): Promise<MaintenanceHistoryFile> {
  const file = maintenanceHistoryPath(cacheDirectory)
  const stamp = await statStamp(file)
  if (stamp === "-") {
    historyReadCache.delete(file)
    return emptyMaintenanceHistory()
  }
  const cached = historyReadCache.get(file)
  if (cached && cached.stamp === stamp) return cached.data
  const data = await readMaintenanceHistoryFresh(file)
  if (historyReadCache.size >= 64) historyReadCache.clear()
  historyReadCache.set(file, { stamp: await statStamp(file), data })
  return data
}

/**
 * Merges a maintenance timestamp/byte record for `dbPath` into `vector-db-maintenance.json` in `cacheDirectory`.
 * Serialized per realm on a promise chain and written atomically (tmp+rename), capped at 512 newest `updatedAt` entries.
 * IO errors are warn-only so maintenance never fails because of history bookkeeping.
 */
export async function recordMaintenanceHistory(
  cacheDirectory: string,
  dbPath: string,
  patch: MaintenanceHistoryPatch,
): Promise<void> {
  const file = maintenanceHistoryPath(cacheDirectory)
  const write = async () => {
    try {
      const current = await readMaintenanceHistoryFresh(file)
      const key = path.resolve(dbPath)
      const prev = current.entries[key] ?? { updatedAt: 0 }
      const nextEntry: MaintenanceHistoryEntry = { ...prev }
      const compactedAt = finiteOrUndefined(patch.lastCompactedAt)
      const prunedAt = finiteOrUndefined(patch.lastPrunedAt)
      const reclaimed = finiteOrUndefined(patch.lastReclaimedBytes)
      if (compactedAt !== undefined) nextEntry.lastCompactedAt = compactedAt
      if (prunedAt !== undefined) nextEntry.lastPrunedAt = prunedAt
      if (reclaimed !== undefined) nextEntry.lastReclaimedBytes = Math.max(0, reclaimed)
      nextEntry.updatedAt = Date.now()

      const merged: Record<string, MaintenanceHistoryEntry> = { ...current.entries, [key]: nextEntry }
      const kept = Object.entries(merged)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, MAX_MAINTENANCE_RECORDS)
      const next: MaintenanceHistoryFile = { version: 1, entries: Object.fromEntries(kept) }
      await writeAtomicJson(file, next)
      historyReadCache.set(file, { stamp: await statStamp(file), data: next })
    } catch (err) {
      log.warn("failed to record vector DB maintenance history", { file, err })
    }
  }
  const task = maintenanceWriteChain.then(write, write)
  maintenanceWriteChain = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function deriveCacheDirectory(resolvedDbPath: string): string {
  const parent = path.dirname(resolvedDbPath)
  return path.basename(parent) === "lancedb" ? path.dirname(parent) : parent
}

function historyInfoFields(history: MaintenanceHistoryFile, dbPath: string | undefined) {
  if (!dbPath) return {}
  const rec = history.entries[path.resolve(dbPath)]
  if (!rec) return {}
  return {
    ...(rec.lastCompactedAt !== undefined ? { lastCompactedAt: rec.lastCompactedAt } : {}),
    ...(rec.lastReclaimedBytes !== undefined ? { lastReclaimedBytes: rec.lastReclaimedBytes } : {}),
  }
}

export function collectionsManifestPath(cacheDirectory: string): string {
  return path.join(cacheDirectory, COLLECTIONS_FILE)
}

export async function readCollections(cacheDirectory: string): Promise<VectorDatabaseCollection[]> {
  const file = collectionsManifestPath(cacheDirectory)
  try {
    const raw = await fs.readFile(file, "utf-8")
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const valid: VectorDatabaseCollection[] = []
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue
      const rec = item as Record<string, unknown>
      if (typeof rec.id !== "string" || !rec.id.trim()) continue
      if (typeof rec.name !== "string" || !rec.name.trim()) continue
      if (typeof rec.workspacePath !== "string" || !rec.workspacePath.trim()) continue
      if (rec.kind !== "virtual" && rec.kind !== "physical") continue
      if (!isValidProvider(rec.provider)) continue
      if (typeof rec.modelId !== "string") continue
      if (typeof rec.dimension !== "number" || !Number.isInteger(rec.dimension) || rec.dimension <= 0) continue
      const includePaths = Array.isArray(rec.includePaths)
        ? (normalizeIncludePaths(rec.includePaths.filter((p): p is string => typeof p === "string")) ?? [])
        : []
      const dbName = typeof rec.dbName === "string" ? rec.dbName.trim() : undefined
      if (dbName !== undefined && !isSafeDbName(dbName)) continue
      if (rec.kind === "physical" && !dbName) continue
      valid.push({
        id: rec.id.trim(),
        name: rec.name.trim(),
        workspacePath: rec.workspacePath,
        kind: rec.kind,
        includePaths,
        ...(dbName ? { dbName } : {}),
        ...(Array.isArray(rec.sourceIds)
          ? { sourceIds: rec.sourceIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) }
          : {}),
        provider: rec.provider,
        modelId: rec.modelId,
        dimension: rec.dimension,
        ...(rec.watcherMode === "live" || rec.watcherMode === "manual" ? { watcherMode: rec.watcherMode } : {}),
        createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
        updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
      })
    }
    return valid
  } catch {
    return []
  }
}

export async function writeCollections(
  cacheDirectory: string,
  collections: readonly VectorDatabaseCollection[],
): Promise<void> {
  const file = collectionsManifestPath(cacheDirectory)
  await writeAtomicJson(file, collections, true)
  invalidateVectorDatabaseCache()
}

export async function upsertCollection(
  cacheDirectory: string,
  collection: VectorDatabaseCollection,
): Promise<VectorDatabaseCollection[]> {
  const list = await readCollections(cacheDirectory)
  const idx = list.findIndex((item) => item.id === collection.id)
  const next = [...list]
  if (idx >= 0) next[idx] = collection
  else next.push(collection)
  await writeCollections(cacheDirectory, next)
  return next
}

export async function removeCollection(cacheDirectory: string, id: string): Promise<VectorDatabaseCollection[]> {
  const list = await readCollections(cacheDirectory)
  const next = list.filter((item) => item.id !== id)
  await writeCollections(cacheDirectory, next)
  return next
}

async function readLanceMetadataAndCounts(dbPath: string): Promise<{
  provider: EmbedderProvider
  modelId: string
  dimension: number
  complete: boolean
  workspacePath?: string
  chunkCount: number
  incompleteFiles?: number
  lastScanError?: string
  liveTableBytes?: number
} | null> {
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath)
  try {
    const tables = await db.tableNames()
    if (!tables.includes("vector") && !tables.includes("metadata")) return null

    const meta: Record<string, string> = {}
    let metaTable: { stats?: () => Promise<{ totalBytes?: number }> } | undefined
    if (tables.includes("metadata")) {
      try {
        const opened = await db.openTable("metadata")
        metaTable = opened as unknown as { stats?: () => Promise<{ totalBytes?: number }> }
        const rows = await opened.query().toArray()
        for (const row of rows as Array<{ key?: unknown; value?: unknown }>) {
          if (typeof row.key === "string" && row.value !== undefined) {
            meta[row.key] = String(row.value)
          }
        }
      } catch (err) {
        log.warn("failed to read LanceDB metadata table", { dbPath, err })
      }
    }

    let chunkCount = 0
    let vecTable: { stats?: () => Promise<{ totalBytes?: number }> } | undefined
    if (tables.includes("vector")) {
      try {
        const opened = await db.openTable("vector")
        vecTable = opened as unknown as { stats?: () => Promise<{ totalBytes?: number }> }
        chunkCount = await opened.countRows()
      } catch (err) {
        log.warn("failed to count LanceDB vector rows", { dbPath, err })
      }
    }

    const tableBytes = async (table?: {
      stats?: () => Promise<{ totalBytes?: number }>
    }): Promise<number | undefined> => {
      if (!table || typeof table.stats !== "function") return undefined
      return Promise.resolve()
        .then(() => table.stats!())
        .then((stats) => {
          const total = stats?.totalBytes
          return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined
        })
        .catch(() => undefined)
    }
    const vecBytes = await tableBytes(vecTable)
    const metaBytes = await tableBytes(metaTable)
    const liveTableBytes = vecBytes !== undefined && metaBytes !== undefined ? vecBytes + metaBytes : undefined

    const provider: EmbedderProvider = isValidProvider(meta.embedding_provider) ? meta.embedding_provider : "openai"
    const modelId = meta.embedding_model_id ?? ""
    const dimRaw = Number(meta.embedding_dimension ?? meta.vector_size ?? 0)
    const dimension = Number.isFinite(dimRaw) && dimRaw > 0 ? Math.round(dimRaw) : 0
    const complete = meta.indexing_complete === "true"
    const workspacePath = meta.workspace_path?.trim() || undefined
    const incompleteRaw = Number(meta.incomplete_files ?? "0")
    const incompleteFiles = Number.isFinite(incompleteRaw) && incompleteRaw > 0 ? Math.floor(incompleteRaw) : undefined
    const lastScanError = meta.last_scan_error ? meta.last_scan_error : undefined

    return {
      provider,
      modelId,
      dimension,
      complete,
      workspacePath,
      chunkCount,
      ...(incompleteFiles !== undefined ? { incompleteFiles } : {}),
      ...(lastScanError !== undefined ? { lastScanError } : {}),
      ...(liveTableBytes !== undefined ? { liveTableBytes } : {}),
    }
  } finally {
    await Promise.resolve(db.close()).catch(() => undefined)
  }
}

async function countCacheFiles(cachePath: string | undefined): Promise<number> {
  if (!cachePath) return 0
  try {
    const raw = await fs.readFile(cachePath, "utf-8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? Object.keys(parsed).length : 0
  } catch {
    return 0
  }
}

async function buildKnownDirectoryLookup(
  workspacePath: string,
  extraKnownPaths: readonly string[] = [],
): Promise<Map<string, string>> {
  const byShortHash = new Map<string, string>()
  const addPath = (candidate: string) => {
    const resolved = path.resolve(candidate)
    const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 16)
    byShortHash.set(hash, resolved)
  }

  addPath(workspacePath)
  for (const extra of extraKnownPaths) addPath(extra)

  try {
    const entries = await fs.readdir(workspacePath, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      addPath(path.join(workspacePath, entry.name))
    }
  } catch {
    // workspace root may not exist in synthetic tests
  }
  return byShortHash
}

function extractDirHashFromDbName(dbName: string, profile?: EmbeddingProfile): string | undefined {
  let stem = dbName
  if (profile && profile.dimension > 0) {
    const suffix = `-${getEmbeddingProfileKey(profile)}`
    if (stem.endsWith(suffix)) {
      stem = stem.slice(0, -suffix.length)
    }
  }
  const match = /-([0-9a-f]{16})$/.exec(stem)
  return match?.[1]
}

function relativeSubfolder(
  workspacePath: string,
  targetPath: string,
): { inWorkspace: boolean; includePaths: string[] } {
  const root = path.resolve(workspacePath)
  const target = path.resolve(targetPath)
  if (root === target) return { inWorkspace: true, includePaths: [] }
  const rel = toPosix(path.relative(root, target))
  if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
    return { inWorkspace: false, includePaths: [] }
  }
  return { inWorkspace: true, includePaths: [rel] }
}

const DISCOVERY_CONCURRENCY = 4

type CachedDbSnapshot = {
  stamp: string
  meta: Awaited<ReturnType<typeof readLanceMetadataAndCounts>> | null
  sizeInfo: { bytes: number; mtimeMs: number }
  reclaimableBytes?: number
}

type CachedCount = {
  stamp: string
  count: number
}

type CachedHashCount = CachedCount & {
  dbPath?: string
}

type CachedVectorFileCount = {
  stamp: string
  count: number
  cachePath?: string
}

const dbSnapshotCache = new Map<string, CachedDbSnapshot>()
const hashCountCache = new Map<string, CachedHashCount>()
const vectorFileCountCache = new Map<string, CachedVectorFileCount>()
const countingVectorFiles = new Map<string, Promise<number>>()
const dbPathToCachePath = new Map<string, string>()
const cachePathToDbPath = new Map<string, string>()
const discoveryInFlight = new Map<string, Promise<VectorDatabaseInfo[]>>()

function linkDbCache(dbPath: string, cachePath?: string): void {
  const db = path.resolve(dbPath)
  if (!cachePath) return
  const cp = path.resolve(cachePath)
  const prevCache = dbPathToCachePath.get(db)
  if (prevCache && prevCache !== cp) cachePathToDbPath.delete(prevCache)
  const prevDb = cachePathToDbPath.get(cp)
  if (prevDb && prevDb !== db) dbPathToCachePath.delete(prevDb)
  dbPathToCachePath.set(db, cp)
  cachePathToDbPath.set(cp, db)
}

export function invalidateVectorDatabaseCache(target?: string): void {
  if (!target) {
    dbSnapshotCache.clear()
    hashCountCache.clear()
    vectorFileCountCache.clear()
    dbPathToCachePath.clear()
    cachePathToDbPath.clear()
    return
  }
  const resolved = path.resolve(target)
  const keys = new Set<string>([resolved])
  const linkedCache = dbPathToCachePath.get(resolved)
  if (linkedCache) keys.add(linkedCache)
  const linkedDb = cachePathToDbPath.get(resolved)
  if (linkedDb) keys.add(linkedDb)

  for (const key of keys) {
    dbSnapshotCache.delete(key)
    vectorFileCountCache.delete(key)
    hashCountCache.delete(key)
  }
  for (const [key, value] of vectorFileCountCache) {
    if (value.cachePath && keys.has(value.cachePath)) vectorFileCountCache.delete(key)
  }
  for (const [key, value] of hashCountCache) {
    if (value.dbPath && keys.has(value.dbPath)) hashCountCache.delete(key)
  }
  for (const [dbKey, cacheKey] of dbPathToCachePath) {
    if (keys.has(dbKey) || keys.has(cacheKey)) {
      dbPathToCachePath.delete(dbKey)
      cachePathToDbPath.delete(cacheKey)
    }
  }
}

async function statStamp(target: string): Promise<string> {
  const st = await fs.stat(target, { bigint: true }).catch(() => null)
  if (!st) return "-"
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

async function dbStamp(dbPath: string): Promise<string> {
  const parts = await Promise.all([
    statStamp(dbPath),
    statStamp(path.join(dbPath, "vector.lance")),
    statStamp(path.join(dbPath, "vector.lance", "_versions")),
    statStamp(path.join(dbPath, "metadata.lance")),
    statStamp(path.join(dbPath, "metadata.lance", "_versions")),
  ])
  return parts.join("|")
}

async function inspectDbCached(dbPath: string): Promise<{
  meta: Awaited<ReturnType<typeof readLanceMetadataAndCounts>> | null
  sizeInfo: { bytes: number; mtimeMs: number }
  stamp: string
  reclaimableBytes?: number
}> {
  const key = path.resolve(dbPath)
  const stamp = await dbStamp(dbPath)
  const cached = dbSnapshotCache.get(key)
  if (cached && cached.stamp === stamp) {
    return {
      meta: cached.meta,
      sizeInfo: cached.sizeInfo,
      stamp: cached.stamp,
      ...(cached.reclaimableBytes !== undefined ? { reclaimableBytes: cached.reclaimableBytes } : {}),
    }
  }
  const [meta, sizeInfo] = await Promise.all([
    readLanceMetadataAndCounts(dbPath).catch(() => null),
    getDirectorySize(dbPath),
  ])
  const liveBytes = meta?.liveTableBytes
  const reclaimableBytes =
    liveBytes !== undefined && !(liveBytes === 0 && (meta?.chunkCount ?? 0) > 0)
      ? Math.max(0, sizeInfo.bytes - liveBytes)
      : undefined
  dbSnapshotCache.set(key, {
    stamp,
    meta,
    sizeInfo,
    ...(reclaimableBytes !== undefined ? { reclaimableBytes } : {}),
  })
  return {
    meta,
    sizeInfo,
    stamp,
    ...(reclaimableBytes !== undefined ? { reclaimableBytes } : {}),
  }
}

async function countHashFilesCached(cachePath: string | undefined, dbPath?: string): Promise<number> {
  if (!cachePath) return 0
  const key = path.resolve(cachePath)
  if (dbPath) linkDbCache(dbPath, key)
  const stamp = await statStamp(cachePath)
  if (stamp === "-") {
    hashCountCache.delete(key)
    return 0
  }
  const cached = hashCountCache.get(key)
  if (cached && cached.stamp === stamp) return cached.count
  const count = await countCacheFiles(cachePath)
  hashCountCache.set(key, { stamp, count, ...(dbPath ? { dbPath: path.resolve(dbPath) } : {}) })
  return count
}

async function countDistinctVectorFiles(dbPath: string): Promise<number> {
  const resolved = canonicalDbPath(dbPath)
  if (!(await pathExists(path.join(resolved, "vector.lance")))) return 0
  const lancedb = await loadLanceDB()
  // Dedicated connection + dedicated table handle pinned via checkoutLatest inside a short lock;
  // stream OUTSIDE native lock so high-lane search is never blocked by a full filePath scan.
  const db = await lancedb.connect(resolved, { readConsistencyInterval: 0 })
  try {
    const table = await withNativeLock(resolved, "normal", async () => {
      const opened = await db.openTable("vector")
      if (typeof opened.checkoutLatest === "function") await opened.checkoutLatest()
      return opened
    })
    const seen = new Set<string>()
    for await (const batch of table.query().select(["filePath"])) {
      const rows = batch.toArray() as Array<{ filePath?: unknown }>
      for (const row of rows) {
        if (typeof row.filePath === "string" && row.filePath.length > 0) seen.add(row.filePath)
      }
    }
    return seen.size
  } finally {
    await Promise.resolve(db.close()).catch(() => undefined)
  }
}

async function resolveVectorFileCount(
  dbPath: string,
  stamp: string,
  cachePath: string | undefined,
  running: boolean,
  fallbackHashCount: number,
): Promise<number> {
  const key = path.resolve(dbPath)
  linkDbCache(key, cachePath)
  const cached = vectorFileCountCache.get(key)
  if (running && cached) return cached.count
  if (!running && cached && cached.stamp === stamp) return cached.count

  let task = countingVectorFiles.get(key)
  if (!task) {
    task = countDistinctVectorFiles(key).finally(() => {
      if (countingVectorFiles.get(key) === task) countingVectorFiles.delete(key)
    })
    countingVectorFiles.set(key, task)
  }
  try {
    const count = await task
    vectorFileCountCache.set(key, {
      stamp,
      count,
      ...(cachePath ? { cachePath: path.resolve(cachePath) } : {}),
    })
    return count
  } catch (err) {
    log.warn("failed to count distinct vector filePaths; using hash cache fallback", { dbPath: key, err })
    return cached?.count ?? fallbackHashCount
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      out[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return out
}

type DiscoveryInput = {
  cacheDirectory: string
  lancedbDirectory: string
  workspacePath: string
  extraKnownPaths?: readonly string[]
  runningUnitPaths?: ReadonlySet<string>
}

export async function discoverVectorDatabases(input: DiscoveryInput): Promise<VectorDatabaseInfo[]> {
  const extraKey = (input.extraKnownPaths ?? [])
    .map((p) => path.resolve(p))
    .sort()
    .join("\0")
  const runningKey = [...(input.runningUnitPaths ?? [])]
    .map((p) => path.resolve(p))
    .sort()
    .join("\0")
  const flightKey = `${path.resolve(input.cacheDirectory)}\0${path.resolve(input.lancedbDirectory)}\0${path.resolve(input.workspacePath)}\0${extraKey}\0${runningKey}`
  const existing = discoveryInFlight.get(flightKey)
  if (existing) return existing
  const promise = runDiscoverVectorDatabases(input).finally(() => {
    if (discoveryInFlight.get(flightKey) === promise) discoveryInFlight.delete(flightKey)
  })
  discoveryInFlight.set(flightKey, promise)
  return promise
}

/**
 * Expands a virtual collection's constituent `unit`/`physical` rows, recursing into nested virtual rows when present.
 * Never falls back to root `workspacePath` when `sourceIds` is non-empty. Deduplicates by `dbPath`.
 */
export function resolveVirtualUnitMembers(
  col: VectorDatabaseCollection,
  units: VectorDatabaseInfo[],
  visited: Set<string> = new Set(),
): VectorDatabaseInfo[] {
  return expandVirtual(col, units, visited).members
}

function expandVirtual(
  col: VectorDatabaseCollection,
  units: VectorDatabaseInfo[],
  visited: Set<string>,
): { members: VectorDatabaseInfo[]; complete: boolean } {
  if (visited.has(col.id)) return { members: [], complete: false }
  visited.add(col.id)
  const members = new Map<string, VectorDatabaseInfo>()
  const add = (u: VectorDatabaseInfo) => {
    const key = u.dbPath ? path.resolve(u.dbPath) : u.id
    if (!members.has(key)) members.set(key, u)
  }

  if (col.sourceIds && col.sourceIds.length > 0) {
    let allFound = true
    for (const srcId of [...new Set(col.sourceIds)]) {
      const matches = units.filter((u) =>
        srcId.startsWith("unit:") ? u.kind === "unit" && u.id === srcId : u.id === srcId,
      )
      if (matches.length === 0) {
        allFound = false
        continue
      }
      for (const u of matches) {
        if (u.kind === "virtual") {
          const subCol: VectorDatabaseCollection = {
            id: u.id,
            name: u.name,
            workspacePath: u.workspacePath,
            kind: "virtual",
            includePaths: u.includePaths ?? [],
            ...(u.sourceIds ? { sourceIds: u.sourceIds } : {}),
            provider: u.provider,
            modelId: u.modelId,
            dimension: u.dimension,
            createdAt: u.updatedAt,
            updatedAt: u.updatedAt,
          }
          const sub = expandVirtual(subCol, units, visited)
          if (!sub.complete || sub.members.length === 0) allFound = false
          for (const m of sub.members) add(m)
        } else {
          add(u)
        }
      }
    }
    visited.delete(col.id)
    const list = [...members.values()]
    return {
      members: list,
      complete: list.length > 0 && allFound && list.every((m) => m.complete),
    }
  }

  const unitDirs =
    col.includePaths.length === 0
      ? [path.resolve(col.workspacePath)]
      : col.includePaths.map((sub) => path.resolve(col.workspacePath, sub))
  let allFound = unitDirs.length > 0
  for (const uDir of unitDirs) {
    const unit = units.find(
      (u) =>
        u.kind === "unit" &&
        path.resolve(u.workspacePath) === uDir &&
        u.provider === col.provider &&
        u.modelId === col.modelId &&
        u.dimension === col.dimension,
    )
    if (!unit) {
      allFound = false
      continue
    }
    add(unit)
  }
  visited.delete(col.id)
  const list = [...members.values()]
  return {
    members: list,
    complete: list.length > 0 && allFound && list.every((m) => m.complete),
  }
}

async function runDiscoverVectorDatabases(input: DiscoveryInput): Promise<VectorDatabaseInfo[]> {
  const { cacheDirectory, lancedbDirectory, workspacePath } = input
  const runningPaths = new Set([...(input.runningUnitPaths ?? [])].map((p) => path.resolve(p)))
  const history = await readMaintenanceHistory(cacheDirectory)
  const collections = await readCollections(cacheDirectory)
  const physicalByDbName = new Map<string, VectorDatabaseCollection>()
  const extraPaths: string[] = [...(input.extraKnownPaths ?? [])]

  for (const col of collections) {
    if (col.kind === "physical" && col.dbName) {
      physicalByDbName.set(col.dbName, col)
    }
    for (const sub of col.includePaths) {
      extraPaths.push(path.join(col.workspacePath, sub))
    }
  }

  const hashLookup = await buildKnownDirectoryLookup(workspacePath, extraPaths)
  const results: VectorDatabaseInfo[] = []

  let dirEntries: Array<{ name: string; isDirectory: () => boolean }> = []
  try {
    dirEntries = await fs.readdir(lancedbDirectory, { withFileTypes: true })
  } catch {
    dirEntries = []
  }

  const candidates = dirEntries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
  const inspected = await mapLimit(candidates, DISCOVERY_CONCURRENCY, async (entry) => {
    const dbName = entry.name
    const dbPath = resolveContainedDbPath(lancedbDirectory, dbName)
    if (!dbPath) return null
    const [hasVec, hasMeta] = await Promise.all([
      pathExists(path.join(dbPath, "vector.lance")),
      pathExists(path.join(dbPath, "metadata.lance")),
    ])
    if (!hasVec && !hasMeta) return null

    const { meta, sizeInfo, stamp, reclaimableBytes } = await inspectDbCached(dbPath)
    const provider: EmbedderProvider = meta?.provider ?? "openai"
    const modelId = meta?.modelId ?? ""
    const dimension = meta?.dimension ?? 0
    const profile: EmbeddingProfile | undefined = dimension > 0 ? { provider, modelId, dimension } : undefined

    const physicalCol = physicalByDbName.get(dbName)
    if (physicalCol) {
      const cachePath = path.join(cacheDirectory, `merged-cache-${physicalCol.id}.json`)
      const hasCache = await pathExists(cachePath)
      const hashCacheCount = hasCache ? await countHashFilesCached(cachePath, dbPath) : undefined
      const running =
        runningPaths.has(path.resolve(physicalCol.workspacePath)) || runningPaths.has(path.resolve(dbPath))
      const fileCount = await resolveVectorFileCount(
        dbPath,
        stamp,
        hasCache ? cachePath : undefined,
        running,
        hashCacheCount ?? 0,
      )
      const inWorkspace = path.resolve(physicalCol.workspacePath) === path.resolve(workspacePath)
      return {
        info: {
          id: physicalCol.id,
          name: physicalCol.name,
          kind: "physical",
          workspacePath: physicalCol.workspacePath,
          includePaths: physicalCol.includePaths,
          isWholeWorkspace: physicalCol.includePaths.length === 0,
          dbName,
          dbPath,
          cachePath: hasCache ? cachePath : undefined,
          provider: physicalCol.provider,
          modelId: physicalCol.modelId,
          dimension: physicalCol.dimension,
          complete: meta?.complete ?? true,
          chunkCount: meta?.chunkCount ?? 0,
          fileCount,
          diskBytes: sizeInfo.bytes,
          updatedAt: Math.max(physicalCol.updatedAt, sizeInfo.mtimeMs),
          watcherMode: physicalCol.watcherMode,
          sourceIds: physicalCol.sourceIds,
          inWorkspace,
          ...(hashCacheCount !== undefined ? { hashCacheCount } : {}),
          ...(reclaimableBytes !== undefined ? { reclaimableBytes } : {}),
          ...(meta?.incompleteFiles !== undefined ? { incompleteFiles: meta.incompleteFiles } : {}),
          ...(meta?.lastScanError !== undefined ? { lastScanError: meta.lastScanError } : {}),
          ...historyInfoFields(history, dbPath),
        } satisfies VectorDatabaseInfo,
      }
    }

    const dirHash = extractDirHashFromDbName(dbName, profile)
    const resolvedUnitDir = meta?.workspacePath ?? (dirHash ? hashLookup.get(dirHash) : undefined)
    const rel = resolvedUnitDir
      ? relativeSubfolder(workspacePath, resolvedUnitDir)
      : { inWorkspace: false, includePaths: [] }
    const candidateCachePath = resolvedUnitDir
      ? path.join(cacheDirectory, computeCacheFilename(resolvedUnitDir, profile))
      : undefined
    const legacyCachePath = resolvedUnitDir
      ? path.join(cacheDirectory, computeCacheFilename(resolvedUnitDir))
      : undefined
    const cachePath =
      candidateCachePath && (await pathExists(candidateCachePath))
        ? candidateCachePath
        : legacyCachePath && (await pathExists(legacyCachePath))
          ? legacyCachePath
          : undefined
    // hashCacheCount is strictly from the profile-matched cache JSON (never legacy unprofiled fallback).
    const hashCacheCount =
      candidateCachePath && (await pathExists(candidateCachePath))
        ? await countHashFilesCached(candidateCachePath, dbPath)
        : undefined
    const fallbackHashCount = hashCacheCount ?? (await countHashFilesCached(cachePath, dbPath))
    const running =
      (resolvedUnitDir ? runningPaths.has(path.resolve(resolvedUnitDir)) : false) ||
      runningPaths.has(path.resolve(dbPath))
    const fileCount = await resolveVectorFileCount(
      dbPath,
      stamp,
      candidateCachePath ?? cachePath,
      running,
      fallbackHashCount,
    )

    const displayName = resolvedUnitDir
      ? rel.inWorkspace
        ? rel.includePaths.length === 0
          ? `Whole Workspace (${path.basename(workspacePath)})`
          : rel.includePaths[0]!
        : path.basename(resolvedUnitDir)
      : dbName

    const info: VectorDatabaseInfo = {
      id: `unit:${dbName}`,
      name: displayName,
      kind: "unit",
      workspacePath: resolvedUnitDir ?? workspacePath,
      includePaths: rel.includePaths,
      isWholeWorkspace: rel.inWorkspace && rel.includePaths.length === 0,
      dbName,
      dbPath,
      cachePath,
      provider,
      modelId,
      dimension,
      complete: meta?.complete ?? false,
      chunkCount: meta?.chunkCount ?? 0,
      fileCount,
      diskBytes: sizeInfo.bytes,
      updatedAt: sizeInfo.mtimeMs,
      inWorkspace: rel.inWorkspace,
      ...(hashCacheCount !== undefined ? { hashCacheCount } : {}),
      ...(reclaimableBytes !== undefined ? { reclaimableBytes } : {}),
      ...(meta?.incompleteFiles !== undefined ? { incompleteFiles: meta.incompleteFiles } : {}),
      ...(meta?.lastScanError !== undefined ? { lastScanError: meta.lastScanError } : {}),
      ...historyInfoFields(history, dbPath),
    }
    return { info }
  })

  const liveDbPaths = new Set<string>()
  for (const item of inspected) {
    if (!item) continue
    if (item.info.dbPath) liveDbPaths.add(path.resolve(item.info.dbPath))
    results.push(item.info)
  }
  const resolvedRoot = path.resolve(lancedbDirectory)
  for (const cachedKey of dbSnapshotCache.keys()) {
    if (path.dirname(cachedKey) === resolvedRoot && !liveDbPaths.has(cachedKey)) {
      invalidateVectorDatabaseCache(cachedKey)
    }
  }

  const virtualCols: VectorDatabaseCollection[] = []
  for (const col of collections) {
    if (col.kind === "physical") {
      // If a physical collection's on-disk directory was deleted externally, still surface it cleanly.
      if (!results.some((r) => r.id === col.id)) {
        const missingDbPath = col.dbName ? resolveContainedDbPath(lancedbDirectory, col.dbName) : undefined
        results.push({
          id: col.id,
          name: col.name,
          kind: "physical",
          workspacePath: col.workspacePath,
          includePaths: col.includePaths,
          isWholeWorkspace: col.includePaths.length === 0,
          dbName: col.dbName,
          dbPath: missingDbPath,
          provider: col.provider,
          modelId: col.modelId,
          dimension: col.dimension,
          complete: false,
          chunkCount: 0,
          fileCount: 0,
          diskBytes: 0,
          updatedAt: col.updatedAt,
          watcherMode: col.watcherMode,
          sourceIds: col.sourceIds,
          inWorkspace: path.resolve(col.workspacePath) === path.resolve(workspacePath),
        })
      }
      continue
    }
    virtualCols.push(col)
  }

  // Virtual collection: aggregate metrics from expanded sourceIds members (or legacy includePaths fallback).
  const virtualIds = new Set(virtualCols.map((c) => c.id))
  const pendingVirtual = [...virtualCols]
  const buildVirtual = (col: VectorDatabaseCollection) => {
    const { members, complete } = expandVirtual(col, results, new Set())
    let chunkCount = 0
    let fileCount = 0
    let diskBytes = 0
    let latestUpdate = col.updatedAt
    let reclaimableSum = 0
    let hasReclaimable = false
    let incompleteSum = 0
    let reclaimedSum = 0
    let hasReclaimed = false
    let lastCompactedAt: number | undefined
    for (const m of members) {
      chunkCount += m.chunkCount
      fileCount += m.fileCount
      diskBytes += m.diskBytes
      if (m.reclaimableBytes !== undefined) {
        reclaimableSum += m.reclaimableBytes
        hasReclaimable = true
      }
      if (m.incompleteFiles !== undefined) incompleteSum += m.incompleteFiles
      if (m.lastReclaimedBytes !== undefined) {
        reclaimedSum += m.lastReclaimedBytes
        hasReclaimed = true
      }
      if (m.lastCompactedAt !== undefined) {
        lastCompactedAt =
          lastCompactedAt === undefined ? m.lastCompactedAt : Math.max(lastCompactedAt, m.lastCompactedAt)
      }
      if (m.updatedAt > latestUpdate) latestUpdate = m.updatedAt
    }
    return {
      id: col.id,
      name: col.name,
      kind: "virtual",
      workspacePath: col.workspacePath,
      includePaths: col.includePaths,
      isWholeWorkspace: col.includePaths.length === 0,
      provider: col.provider,
      modelId: col.modelId,
      dimension: col.dimension,
      complete,
      chunkCount,
      fileCount,
      diskBytes,
      updatedAt: latestUpdate,
      watcherMode: col.watcherMode,
      sourceIds: col.sourceIds,
      inWorkspace: path.resolve(col.workspacePath) === path.resolve(workspacePath),
      constituentIds: members.map((m) => m.id),
      ...(hasReclaimable ? { reclaimableBytes: reclaimableSum } : {}),
      ...(incompleteSum > 0 ? { incompleteFiles: incompleteSum } : {}),
      ...(hasReclaimed ? { lastReclaimedBytes: reclaimedSum } : {}),
      ...(lastCompactedAt !== undefined ? { lastCompactedAt } : {}),
    } satisfies VectorDatabaseInfo
  }

  for (let pass = 0; pass <= virtualCols.length && pendingVirtual.length > 0; pass += 1) {
    for (let i = pendingVirtual.length - 1; i >= 0; i -= 1) {
      const col = pendingVirtual[i]!
      const dependsOnPendingVirtual = (col.sourceIds ?? []).some(
        (id) => virtualIds.has(id) && pendingVirtual.some((p) => p.id === id),
      )
      if (dependsOnPendingVirtual) continue
      results.push(buildVirtual(col))
      pendingVirtual.splice(i, 1)
    }
  }
  for (const col of pendingVirtual.splice(0)) {
    results.push(buildVirtual(col))
  }

  return results.sort((a, b) => {
    if (a.inWorkspace !== b.inWorkspace) return a.inWorkspace ? -1 : 1
    if (a.kind !== b.kind) {
      const order: Record<VectorDatabaseKind, number> = { virtual: 0, physical: 1, unit: 2 }
      return order[a.kind] - order[b.kind]
    }
    return a.name.localeCompare(b.name)
  })
}

export async function compactVectorDatabase(
  dbPath: string,
  retentionMs = LANCEDB_CLEANUP_RETENTION_MS,
  cacheDirectory?: string,
): Promise<CompactDatabaseResult> {
  const resolvedDb = path.resolve(dbPath)
  const before = (await getDirectorySize(resolvedDb)).bytes
  if (!(await pathExists(resolvedDb))) {
    return { beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 }
  }
  const lancedb = await loadLanceDB()
  // Raw LanceDB calls only inside withNativeLock (never LancedBVectorStore methods -> no nested native).
  await withNativeLock(resolvedDb, "normal", async () => {
    const db = await lancedb.connect(resolvedDb)
    try {
      const tables = await db.tableNames()
      const cutoff = new Date(Date.now() - Math.max(0, retentionMs))
      const openTables: Array<{ optimize: (opts: unknown) => Promise<unknown> }> = []
      for (const tableName of ["vector", "metadata"]) {
        if (!tables.includes(tableName)) continue
        const table = await db.openTable(tableName)
        if (typeof table.checkoutLatest === "function") await table.checkoutLatest()
        openTables.push(table)
      }
      for (const table of openTables) {
        await table.optimize({ cleanupOlderThan: cutoff, deleteUnverified: false })
      }
    } finally {
      await Promise.resolve(db.close()).catch(() => undefined)
    }
  })
  const after = (await getDirectorySize(resolvedDb)).bytes
  invalidateVectorDatabaseCache(resolvedDb)
  await recordMaintenanceHistory(cacheDirectory ?? deriveCacheDirectory(resolvedDb), resolvedDb, {
    lastCompactedAt: Date.now(),
    lastReclaimedBytes: Math.max(0, before - after),
  })
  return {
    beforeBytes: before,
    afterBytes: after,
    reclaimedBytes: Math.max(0, before - after),
  }
}

export async function pruneVectorDatabase(input: {
  dbPath: string
  cachePath?: string
  unitDir: string
  ancestorRoot?: string
  retentionMs?: number
  cacheDirectory?: string
}): Promise<PruneDatabaseResult> {
  const { cachePath, unitDir, ancestorRoot, retentionMs = LANCEDB_CLEANUP_RETENTION_MS } = input
  const resolvedDb = path.resolve(input.dbPath)
  const before = (await getDirectorySize(resolvedDb)).bytes
  if (!(await pathExists(resolvedDb))) {
    return { removedFiles: 0, removedChunks: 0, beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 }
  }

  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(resolvedDb)
  let removedFiles = 0
  let removedChunks = 0
  let cache: Record<string, unknown> | undefined
  let dirty = false
  const flushCache = async () => {
    if (!cache || !cachePath || !dirty) return
    try {
      await writeAtomicJson(cachePath, cache)
      dirty = false
      invalidateVectorDatabaseCache(cachePath)
    } catch (err) {
      log.warn("failed to persist hash cache after vector prune", { cachePath, err })
    }
  }

  try {
    const openedTables = await withNativeLock(resolvedDb, "normal", async () => {
      const tables = await db.tableNames()
      const table: any = tables.includes("vector") ? await db.openTable("vector") : undefined
      const metaTable: any = tables.includes("metadata") ? await db.openTable("metadata") : undefined
      if (table && typeof table.checkoutLatest === "function") await table.checkoutLatest()
      if (metaTable && typeof metaTable.checkoutLatest === "function") await metaTable.checkoutLatest()
      return { table, metaTable }
    })
    const table = openedTables.table
    const metaTable = openedTables.metaTable
    if (table) {
      if (cachePath && (await pathExists(cachePath))) {
        try {
          const parsed = JSON.parse(await fs.readFile(cachePath, "utf-8"))
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            cache = parsed as Record<string, unknown>
          }
        } catch (err) {
          log.warn("failed to read hash cache JSON before prune", { cachePath, err })
        }
      }

      const totalBefore = await withNativeLock<number>(resolvedDb, "normal", () => table.countRows().then(Number))
      const fileSet = new Set<string>()
      for await (const batch of table.query().select(["filePath"])) {
        const rows = batch.toArray() as Array<{ filePath?: unknown }>
        for (const row of rows) {
          if (typeof row.filePath === "string" && row.filePath.length > 0) {
            fileSet.add(row.filePath)
          }
        }
      }

      // FS stat + ignore checks run outside any native lock.
      const stalePaths = await findStaleVectorPaths(fileSet, { unitDir, ancestorRoot })
      for (let i = 0; i < stalePaths.length; i += DELETE_PATH_CHUNK_SIZE) {
        const chunk = stalePaths.slice(i, i + DELETE_PATH_CHUNK_SIZE)
        const escaped = chunk.map((fp) => `'${escapeSql(fp)}'`).join(", ")
        // Rows deleted first; cache keys removed and persisted only after delete succeeds.
        await withNativeLock(resolvedDb, "normal", () => table.delete(`\`filePath\` IN (${escaped})`))
        removedFiles += chunk.length
        if (cache) {
          for (const rel of chunk) {
            delete cache[path.resolve(unitDir, rel)]
          }
          dirty = true
          await flushCache()
        }
      }

      // Also clean cache-only stale entries (missing/ignored/outside unit files without vector rows).
      if (cache) {
        const staleKeys = await findStaleCacheKeys(cache, { unitDir, ancestorRoot })
        if (staleKeys.length > 0) {
          for (const key of staleKeys) delete cache[key]
          dirty = true
        }
        await flushCache()
      }

      const cutoff = new Date(Date.now() - Math.max(0, retentionMs))
      const totalAfter = await withNativeLock<number>(resolvedDb, "normal", () => table.countRows().then(Number))
      removedChunks = Math.max(0, totalBefore - totalAfter)
      await withNativeLock(resolvedDb, "low", async () => {
        await table.optimize({ cleanupOlderThan: cutoff, deleteUnverified: false })
        if (metaTable) await metaTable.optimize({ cleanupOlderThan: cutoff, deleteUnverified: false })
      })
      invalidateVectorDatabaseCache(resolvedDb)
      if (cachePath) invalidateVectorDatabaseCache(cachePath)
    }
  } finally {
    await flushCache()
    await Promise.resolve(db.close()).catch(() => undefined)
  }

  const after = (await getDirectorySize(resolvedDb)).bytes
  const reclaimedBytes = Math.max(0, before - after)
  const historyDir =
    input.cacheDirectory ?? (cachePath ? path.dirname(path.resolve(cachePath)) : deriveCacheDirectory(resolvedDb))
  await recordMaintenanceHistory(historyDir, resolvedDb, {
    lastPrunedAt: Date.now(),
    lastReclaimedBytes: reclaimedBytes,
  })
  invalidateVectorDatabaseCache(resolvedDb)
  if (cachePath) invalidateVectorDatabaseCache(cachePath)
  return {
    removedFiles,
    removedChunks,
    beforeBytes: before,
    afterBytes: after,
    reclaimedBytes,
  }
}

/**
 * Non-live on-disk maintenance used by the worker when no live manager owns `dbPath` in this realm.
 * Prechecks `vector.lance` and `metadata.lance` so it NEVER creates directories or tables.
 * Never calls open(), initialize(), mkdir, markIndexing* methods, or dropTable; never touches `indexing_complete`.
 */
export async function maintainOfflineVectorDatabase(input: {
  dbPath: string
  unitDir: string
  ancestorRoot?: string
  cachePath?: string
  prune: boolean
  compact: boolean
  retentionMs?: number
  isCancelled?: () => boolean
}): Promise<MaintainTablesResult> {
  const resolvedDb = path.resolve(input.dbPath)
  if (
    !(await pathExists(resolvedDb)) ||
    !(await pathExists(path.join(resolvedDb, "vector.lance"))) ||
    !(await pathExists(path.join(resolvedDb, "metadata.lance")))
  ) {
    return {
      removedFiles: 0,
      removedChunks: 0,
      beforeBytes: 0,
      afterBytes: 0,
      reclaimedBytes: 0,
      skipped: "not_indexed",
    }
  }

  const beforeBytes = (await getDirectorySize(resolvedDb)).bytes
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(resolvedDb, { readConsistencyInterval: 0 })
  let removedFiles = 0
  let removedChunks = 0
  let cancelled = input.isCancelled?.() === true
  const unitDir = path.resolve(input.unitDir)
  const cachePath = input.cachePath
  let workingCache: Record<string, unknown> | undefined
  let dirty = false
  let cacheLoaded = false
  if (cachePath && (await pathExists(cachePath))) {
    try {
      const parsed = JSON.parse(await fs.readFile(cachePath, "utf-8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        workingCache = parsed as Record<string, unknown>
        cacheLoaded = true
      }
    } catch (err) {
      log.warn("failed to read offline hash cache before maintenance", { cachePath, err })
    }
  }
  const persistCache = async () => {
    if (!cacheLoaded || !workingCache || !cachePath || !dirty) return
    try {
      await writeAtomicJson(cachePath, workingCache)
      dirty = false
      invalidateVectorDatabaseCache(cachePath)
    } catch (err) {
      log.warn("failed to persist offline hash cache after vector prune", { cachePath, err })
    }
  }

  try {
    const { vectorTable, metaTable } = await withNativeLock(resolvedDb, "normal", async () => {
      const tables = await db.tableNames()
      const vectorTable = tables.includes("vector") ? await db.openTable("vector") : undefined
      const metaTable = tables.includes("metadata") ? await db.openTable("metadata") : undefined
      if (vectorTable && typeof vectorTable.checkoutLatest === "function") await vectorTable.checkoutLatest()
      if (metaTable && typeof metaTable.checkoutLatest === "function") await metaTable.checkoutLatest()
      return { vectorTable, metaTable }
    })

    if (input.prune && vectorTable && !cancelled) {
      const fileSet = new Set<string>()
      // Stream pinned snapshot OUTSIDE native lock.
      for await (const batch of vectorTable.query().select(["filePath"])) {
        const rows = batch.toArray() as Array<{ filePath?: unknown }>
        for (const row of rows) {
          if (typeof row.filePath === "string" && row.filePath.length > 0) fileSet.add(row.filePath)
        }
      }
      const stalePaths = await findStaleVectorPaths(fileSet, {
        unitDir,
        ancestorRoot: input.ancestorRoot,
      })
      const totalBefore = await withNativeLock<number>(resolvedDb, "normal", async () =>
        Number(await vectorTable.countRows()),
      )
      for (let i = 0; i < stalePaths.length; i += DELETE_PATH_CHUNK_SIZE) {
        if (input.isCancelled?.()) {
          cancelled = true
          break
        }
        const chunk = stalePaths.slice(i, i + DELETE_PATH_CHUNK_SIZE)
        const escaped = chunk.map((fp) => `'${escapeSql(fp)}'`).join(", ")
        // Rows deleted first inside lock; cache keys removed & atomically persisted ONLY AFTER delete succeeds.
        // On cancel we break before the next chunk, so every already-deleted chunk is already persisted.
        await withNativeLock(resolvedDb, "normal", () => vectorTable.delete(`\`filePath\` IN (${escaped})`))
        removedFiles += chunk.length
        if (workingCache && cacheLoaded && cachePath) {
          for (const rel of chunk) {
            delete workingCache[path.resolve(unitDir, rel)]
          }
          dirty = true
          await persistCache()
        }
      }
      const totalAfter = await withNativeLock<number>(resolvedDb, "normal", async () =>
        Number(await vectorTable.countRows()),
      )
      removedChunks = Math.max(0, totalBefore - totalAfter)

      // Non-cancelled tail: also clean cache-only stale keys (files with no vector rows).
      if (!cancelled && !input.isCancelled?.() && workingCache && cacheLoaded && cachePath) {
        const staleKeys = await findStaleCacheKeys(workingCache, {
          unitDir,
          ancestorRoot: input.ancestorRoot,
        })
        if (staleKeys.length > 0) {
          for (const key of staleKeys) delete workingCache[key]
          dirty = true
        }
        await persistCache()
      }
      if (input.isCancelled?.()) cancelled = true
      invalidateVectorDatabaseCache(resolvedDb)
    }

    if (input.compact && !cancelled && !input.isCancelled?.()) {
      const cutoff = new Date(Date.now() - Math.max(0, input.retentionMs ?? LANCEDB_CLEANUP_RETENTION_MS))
      if (vectorTable) {
        await withNativeLock(resolvedDb, "low", () =>
          vectorTable.optimize({
            cleanupOlderThan: cutoff,
            deleteUnverified: false,
          }),
        )
      }
      if (metaTable && !input.isCancelled?.()) {
        await withNativeLock(resolvedDb, "low", () =>
          metaTable.optimize({
            cleanupOlderThan: cutoff,
            deleteUnverified: false,
          }),
        )
      } else if (input.isCancelled?.()) {
        cancelled = true
      }
      invalidateVectorDatabaseCache(resolvedDb)
    }
    if (input.isCancelled?.()) cancelled = true
  } finally {
    // Never lose cache cleanup for chunks whose vector rows were already deleted, even on throw/cancel.
    await persistCache()
    invalidateVectorDatabaseCache(resolvedDb)
    if (cachePath) invalidateVectorDatabaseCache(cachePath)
    await Promise.resolve(db.close()).catch(() => undefined)
  }

  const afterBytes = (await getDirectorySize(resolvedDb)).bytes
  return {
    removedFiles,
    removedChunks,
    beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    ...(cancelled ? { skipped: "cancelled" as const } : {}),
  }
}

export async function deleteVectorDatabaseFiles(input: { dbPath?: string; cachePath?: string }): Promise<void> {
  if (input.dbPath) invalidateVectorDatabaseCache(input.dbPath)
  if (input.cachePath) invalidateVectorDatabaseCache(input.cachePath)
  if (input.dbPath && (await pathExists(input.dbPath))) {
    await fs.rm(input.dbPath, { recursive: true, force: true })
  }
  if (input.cachePath && (await pathExists(input.cachePath))) {
    await fs.rm(input.cachePath, { force: true })
  }
}

function toPlainVector(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw as number[]
  if (ArrayBuffer.isView(raw)) return Array.from(raw as Float32Array)
  if (raw && typeof (raw as { toArray?: () => unknown }).toArray === "function") {
    return Array.from((raw as { toArray: () => ArrayLike<number> }).toArray())
  }
  return []
}

export async function extractSubfolderDatabase(input: {
  sourceDbPath: string
  sourceCachePath?: string
  workspacePath: string
  subfolder: string
  targetCacheDirectory: string
  targetLancedbDirectory: string
  profile: EmbeddingProfile
  applyIgnore?: boolean
  markComplete?: boolean
  fileExtensions?: readonly string[]
  skipIfEmpty?: boolean
  /** Optional root directory for `ignore` ancestor checks (defaults to `workspacePath`). */
  ancestorRoot?: string
  /** Sync predicate returning true when a live unit manages `targetUnitDir` (guards TOCTOU target replacement). */
  isTargetInUse?: (
    targetUnitDir: string,
    profile?: { provider?: string; modelId?: string; dimension?: number },
  ) => boolean
}): Promise<ExtractSubfolderResult> {
  const {
    sourceDbPath,
    sourceCachePath,
    workspacePath,
    targetCacheDirectory,
    targetLancedbDirectory,
    profile,
    applyIgnore = true,
    markComplete = false,
    skipIfEmpty = false,
    ancestorRoot,
  } = input
  const normalizedSub = normalizeIncludePaths([input.subfolder])?.[0]
  if (!normalizedSub) {
    throw new Error(`Invalid subfolder path: ${input.subfolder}`)
  }

  const normalizedExts = normalizeFileExtensions(input.fileExtensions)
  const extAllowlist = normalizedExts ? new Set(normalizedExts) : undefined

  const unitDir = path.resolve(workspacePath, normalizedSub)
  const targetDbName = computeLanceDBName(unitDir, profile)
  const targetDbPath = path.join(targetLancedbDirectory, targetDbName)
  const targetCachePath = path.join(targetCacheDirectory, computeCacheFilename(unitDir, profile))
  const ignore = applyIgnore ? await loadIgnore(unitDir, ancestorRoot ?? workspacePath) : undefined

  await fs.mkdir(targetLancedbDirectory, { recursive: true })
  await fs.mkdir(targetCacheDirectory, { recursive: true })

  // Stage extraction into a temporary directory and atomically move into targetDbPath on success
  // so an interrupted slice never leaves a corrupt/partial LanceDB store on disk.
  const stagingDbPath = path.join(targetLancedbDirectory, `.slice-${targetDbName}-${process.pid}-${randomUUID()}.tmp`)
  await fs.mkdir(stagingDbPath, { recursive: true })

  const lancedb = await loadLanceDB()
  const srcDb = await lancedb.connect(sourceDbPath)
  let dstDb: Awaited<ReturnType<typeof lancedb.connect>> | null = null

  const prefixPosix = `${normalizedSub}/`
  const prefixWin = `${normalizedSub.replaceAll("/", "\\")}\\`
  const escapeLike = (p: string) => `${escapeSql(p.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_"))}%`
  const prefixLikePosix = escapeLike(prefixPosix)
  const prefixLikeWin = escapeLike(prefixWin)
  const whereClause =
    prefixLikePosix === prefixLikeWin
      ? `\`filePath\` LIKE '${prefixLikePosix}'`
      : `(\`filePath\` LIKE '${prefixLikePosix}' OR \`filePath\` LIKE '${prefixLikeWin}')`

  let extractedChunks = 0
  const extractedFileSet = new Set<string>()
  const extractedFileHashes = new Map<string, string>()
  const skippedIgnoredSet = new Set<string>()

  try {
    const srcTables = await srcDb.tableNames()
    if (!srcTables.includes("vector")) {
      if (skipIfEmpty) {
        await fs.rm(stagingDbPath, { recursive: true, force: true }).catch(() => undefined)
        return {
          targetDbName,
          targetDbPath,
          targetCachePath,
          extractedFiles: 0,
          extractedChunks: 0,
          skippedIgnoredFiles: 0,
          diskBytes: 0,
        }
      }
    }

    dstDb = await lancedb.connect(stagingDbPath)
    let dstTable: any = null
    let pending: Array<{
      id: string
      vector: number[]
      filePath: string
      fileHash: string
      codeChunk: string
      startLine: number
      endLine: number
    }> = []

    const flush = async () => {
      if (pending.length === 0 || !dstDb) return
      if (!dstTable) {
        dstTable = await dstDb.createTable("vector", pending)
      } else {
        await dstTable.add(pending)
      }
      extractedChunks += pending.length
      pending = []
    }

    if (srcTables.includes("vector")) {
      const srcTable = await srcDb.openTable("vector")
      for await (const batch of srcTable.query().where(whereClause)) {
        const rows = batch.toArray() as Array<Record<string, unknown>>
        for (const row of rows) {
          const rawPath = typeof row.filePath === "string" ? toPosix(row.filePath) : ""
          if (!rawPath.startsWith(prefixPosix)) continue
          const stripped = rawPath.slice(prefixPosix.length)
          if (!stripped) continue

          if (extAllowlist) {
            const ext = path.extname(stripped).toLowerCase()
            if (!extAllowlist.has(ext)) {
              skippedIgnoredSet.add(stripped)
              continue
            }
          }

          if (applyIgnore) {
            const abs = path.resolve(unitDir, stripped)
            if (FileIgnore.match(stripped) || ignore?.ignores(stripped) || !(await pathExists(abs))) {
              skippedIgnoredSet.add(stripped)
              continue
            }
          }

          const vector = toPlainVector(row.vector)
          if (vector.length !== profile.dimension) continue

          const fileHash = String(row.fileHash ?? "")
          extractedFileSet.add(stripped)
          if (fileHash && !extractedFileHashes.has(stripped)) {
            extractedFileHashes.set(stripped, fileHash)
          }
          pending.push({
            id: String(row.id),
            vector,
            filePath: stripped,
            fileHash,
            codeChunk: String(row.codeChunk ?? ""),
            startLine: Number(row.startLine ?? 0),
            endLine: Number(row.endLine ?? 0),
          })

          if (pending.length >= STREAM_WRITE_BATCH_SIZE) {
            await flush()
          }
        }
      }
      await flush()
    }

    if (extractedChunks === 0 && skipIfEmpty) {
      await Promise.resolve(dstDb.close()).catch(() => undefined)
      dstDb = null
      await fs.rm(stagingDbPath, { recursive: true, force: true }).catch(() => undefined)
      return {
        targetDbName,
        targetDbPath,
        targetCachePath,
        extractedFiles: 0,
        extractedChunks: 0,
        skippedIgnoredFiles: skippedIgnoredSet.size,
        diskBytes: 0,
      }
    }

    await finalizeVectorDatabaseTables({
      dstDb,
      dstTable,
      profile,
      workspacePath: unitDir,
      markComplete,
    })
  } catch (err) {
    await Promise.resolve(dstDb?.close()).catch(() => undefined)
    dstDb = null
    await fs.rm(stagingDbPath, { recursive: true, force: true }).catch(() => undefined)
    throw err
  } finally {
    await Promise.resolve(srcDb.close()).catch(() => undefined)
    if (dstDb) {
      await Promise.resolve(dstDb.close()).catch(() => undefined)
    }
  }

  // Extract matching file hashes into the unit store's cache file so incremental scans skip unchanged files.
  const extractedCache: Record<string, string> = {}
  let hadSourceCache = false
  if (sourceCachePath && (await pathExists(sourceCachePath))) {
    try {
      const raw = await fs.readFile(sourceCachePath, "utf-8")
      const srcCache = JSON.parse(raw) as Record<string, string>
      hadSourceCache = true
      const unitPrefix = `${toPosix(unitDir)}/`
      for (const [key, hash] of Object.entries(srcCache)) {
        const posixKey = toPosix(key)
        if (!posixKey.startsWith(unitPrefix)) continue
        const rel = posixKey.slice(unitPrefix.length)
        if (!extractedFileSet.has(rel)) continue
        extractedCache[key] = hash
      }
    } catch (err) {
      log.warn("failed to extract cache hashes for subfolder", { sourceCachePath, subfolder: normalizedSub, err })
    }
  }

  // When the source index is complete (or has no separate cache file, e.g. physical snapshot),
  // backfill any extracted file hashes directly from the vector rows so unchanged files never re-embed.
  if (markComplete || !hadSourceCache) {
    for (const [rel, fileHash] of extractedFileHashes.entries()) {
      const absKey = path.resolve(unitDir, rel)
      if (!(absKey in extractedCache)) {
        extractedCache[absKey] = fileHash
      }
    }
  }

  // Replace targetDbPath via backup rename -> staging rename -> target cache write.
  // Keep the .old-slice backup until BOTH the target DB and target cache JSON are in place; on any failure
  // roll back the target DB so a new complete DB can never be paired with a stale/missing cache JSON.
  // Serialized on targetDbPath's native lane (only filesystem/sync callbacks inside -> never nested native).
  await withNativeLock(canonicalDbPath(targetDbPath), "normal", async () => {
    const backupDbPath = path.join(
      targetLancedbDirectory,
      `.old-slice-${targetDbName}-${process.pid}-${randomUUID()}.tmp`,
    )
    let backedUp = false
    let swapped = false
    try {
      if (input.isTargetInUse?.(unitDir, profile)) {
        throw new AutoSliceTargetInUseError(targetDbPath)
      }
      if (await pathExists(targetDbPath)) {
        await fs.rename(targetDbPath, backupDbPath)
        backedUp = true
      }
      await fs.rename(stagingDbPath, targetDbPath)
      swapped = true
      await writeAtomicJson(targetCachePath, extractedCache)
    } catch (err) {
      await fs.rm(stagingDbPath, { recursive: true, force: true }).catch(() => undefined)
      if (backedUp) {
        try {
          if (swapped) await fs.rm(targetDbPath, { recursive: true, force: true })
          await fs.rename(backupDbPath, targetDbPath)
          backedUp = false
        } catch (restoreErr) {
          log.error("failed to restore previous slice target after swap/cache failure; backup preserved", {
            targetDbPath,
            backupDbPath,
            restoreErr,
          })
          throw new Error(
            `Auto-slice failed (${err instanceof Error ? err.message : String(err)}) and restoring previous target failed; previous DB preserved at ${backupDbPath}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
            { cause: err },
          )
        }
      } else if (swapped) {
        await fs.rm(targetDbPath, { recursive: true, force: true }).catch((rmErr) => {
          log.warn("failed to remove newly sliced target after cache write failure", { targetDbPath, rmErr })
        })
      }
      invalidateVectorDatabaseCache(targetDbPath)
      invalidateVectorDatabaseCache(targetCachePath)
      throw err
    }

    // Only delete backup after confirmed target DB + target cache success.
    if (backedUp) {
      await fs.rm(backupDbPath, { recursive: true, force: true }).catch((err) => {
        log.warn("failed to remove previous slice target backup", { backupDbPath, err })
      })
    }
    invalidateVectorDatabaseCache(targetDbPath)
    invalidateVectorDatabaseCache(targetCachePath)
  })

  const diskBytes = (await getDirectorySize(targetDbPath)).bytes
  return {
    targetDbName,
    targetDbPath,
    targetCachePath,
    extractedFiles: extractedFileSet.size,
    extractedChunks,
    skippedIgnoredFiles: skippedIgnoredSet.size,
    diskBytes,
  }
}

function matchesEmbeddingProfile(
  meta: { provider: EmbedderProvider; modelId: string; dimension: number },
  profile: EmbeddingProfile,
): boolean {
  if (meta.dimension !== profile.dimension) return false
  if (meta.provider !== profile.provider) return false
  if (meta.modelId && profile.modelId && meta.modelId !== profile.modelId) return false
  return true
}

async function resolveUnitCachePath(
  cacheDirectory: string,
  unitDir: string,
  profile: EmbeddingProfile,
): Promise<string | undefined> {
  const profiled = path.join(cacheDirectory, computeCacheFilename(unitDir, profile))
  if (await pathExists(profiled)) return profiled
  const legacy = path.join(cacheDirectory, computeCacheFilename(unitDir))
  if (await pathExists(legacy)) return legacy
  return undefined
}

/**
 * Automatically slices a subfolder unit database locally from an existing matching-profile
 * ancestor or whole-workspace LanceDB store so users don't pay or wait to re-embed files
 * that were already scanned as part of a broader index.
 *
 * - Never overwrites an existing non-empty/complete target subfolder database.
 * - Deduplicates concurrent calls targeting the same subfolder database.
 * - Checks closest ancestor unit store first (for nested paths like `a/b` when `a` is indexed),
 *   then whole-workspace unit store, then whole-workspace physical snapshot.
 */
export async function tryAutoSliceSubfolderDatabase(input: {
  workspacePath: string
  subfolder: string
  cacheDirectory: string
  lancedbDirectory: string
  profile: EmbeddingProfile
  fileExtensions?: readonly string[]
  isTargetInUse?: (
    targetUnitDir: string,
    profile?: { provider?: string; modelId?: string; dimension?: number },
  ) => boolean
}): Promise<AutoSliceSubfolderResult> {
  const normalizedSub = normalizeIncludePaths([input.subfolder])?.[0]
  if (!normalizedSub) {
    return {
      sliced: false,
      reason: "no_source",
      extractedFiles: 0,
      extractedChunks: 0,
      skippedIgnoredFiles: 0,
      diskBytes: 0,
    }
  }

  const workspaceRoot = path.resolve(input.workspacePath)
  const unitDir = path.resolve(workspaceRoot, normalizedSub)
  const targetDbName = computeLanceDBName(unitDir, input.profile)
  const targetDbPath = path.join(input.lancedbDirectory, targetDbName)

  const existingTask = inFlightAutoSlices.get(targetDbPath)
  if (existingTask) return existingTask

  const task = (async (): Promise<AutoSliceSubfolderResult> => {
    const liveReturn = (): AutoSliceSubfolderResult => ({
      sliced: false,
      reason: "live_unit",
      extractedFiles: 0,
      extractedChunks: 0,
      skippedIgnoredFiles: 0,
      diskBytes: 0,
    })
    const isTargetLive = () => input.isTargetInUse?.(unitDir, input.profile) ?? false

    if (isTargetLive()) return liveReturn()

    // 1. Do not overwrite an existing populated or complete target subfolder DB.
    if (await pathExists(path.join(targetDbPath, "vector.lance"))) {
      const targetMeta = await readLanceMetadataAndCounts(targetDbPath).catch(() => null)
      if (targetMeta && (targetMeta.chunkCount > 0 || targetMeta.complete)) {
        return {
          sliced: false,
          reason: "target_exists",
          extractedFiles: 0,
          extractedChunks: 0,
          skippedIgnoredFiles: 0,
          diskBytes: 0,
        }
      }
    }

    // 2. Build ordered list of ancestor unit candidates (closest parent -> workspace root),
    //    followed by any matching whole-workspace physical snapshot.
    const candidates: Array<{
      id: string
      name: string
      sourceBaseDir: string
      relativeSlice: string
      dbPath: string
      cachePath?: string
    }> = []

    const segments = normalizedSub.split("/")
    for (let depth = segments.length - 1; depth >= 1; depth -= 1) {
      const parentRel = segments.slice(0, depth).join("/")
      const sliceRel = segments.slice(depth).join("/")
      const parentDir = path.resolve(workspaceRoot, parentRel)
      const parentDbName = computeLanceDBName(parentDir, input.profile)
      candidates.push({
        id: `unit:${parentDbName}`,
        name: parentRel,
        sourceBaseDir: parentDir,
        relativeSlice: sliceRel,
        dbPath: path.join(input.lancedbDirectory, parentDbName),
        cachePath: await resolveUnitCachePath(input.cacheDirectory, parentDir, input.profile),
      })
    }

    const wholeDbName = computeLanceDBName(workspaceRoot, input.profile)
    candidates.push({
      id: `unit:${wholeDbName}`,
      name: `Whole Workspace (${path.basename(workspaceRoot)})`,
      sourceBaseDir: workspaceRoot,
      relativeSlice: normalizedSub,
      dbPath: path.join(input.lancedbDirectory, wholeDbName),
      cachePath: await resolveUnitCachePath(input.cacheDirectory, workspaceRoot, input.profile),
    })

    const collections = await readCollections(input.cacheDirectory)
    for (const col of collections) {
      if (col.kind !== "physical" || !col.dbName) continue
      const contained = resolveContainedDbPath(input.lancedbDirectory, col.dbName)
      if (!contained) continue
      if (path.resolve(col.workspacePath) !== workspaceRoot) continue
      if (col.includePaths.length !== 0) continue
      if (!matchesEmbeddingProfile(col, input.profile)) continue
      const snapCache = path.join(input.cacheDirectory, `merged-cache-${col.id}.json`)
      candidates.push({
        id: col.id,
        name: col.name,
        sourceBaseDir: workspaceRoot,
        relativeSlice: normalizedSub,
        dbPath: contained,
        cachePath: (await pathExists(snapCache)) ? snapCache : undefined,
      })
    }

    // 3. Pick the first matching, populated, COMPLETE source DB and slice locally.
    let sawIncompleteSource = false
    for (const candidate of candidates) {
      if (!(await pathExists(path.join(candidate.dbPath, "vector.lance")))) continue
      const meta = await readLanceMetadataAndCounts(candidate.dbPath).catch(() => null)
      if (!meta || meta.chunkCount <= 0) continue
      if (!matchesEmbeddingProfile(meta, input.profile)) continue
      if (meta.complete !== true) {
        sawIncompleteSource = true
        continue
      }

      if (isTargetLive()) return liveReturn()

      let extracted: ExtractSubfolderResult
      try {
        extracted = await extractSubfolderDatabase({
          sourceDbPath: candidate.dbPath,
          sourceCachePath: candidate.cachePath,
          workspacePath: candidate.sourceBaseDir,
          subfolder: candidate.relativeSlice,
          targetCacheDirectory: input.cacheDirectory,
          targetLancedbDirectory: input.lancedbDirectory,
          profile: input.profile,
          applyIgnore: true,
          markComplete: true,
          fileExtensions: input.fileExtensions,
          skipIfEmpty: true,
          ancestorRoot: workspaceRoot,
          isTargetInUse: input.isTargetInUse,
        })
      } catch (err) {
        if (err instanceof AutoSliceTargetInUseError || (err as Error)?.name === "AutoSliceTargetInUseError") {
          return liveReturn()
        }
        throw err
      }

      if (extracted.extractedChunks === 0) {
        return {
          sliced: false,
          reason: "empty_slice",
          sourceId: candidate.id,
          sourceName: candidate.name,
          sourceComplete: true,
          extractedFiles: 0,
          extractedChunks: 0,
          skippedIgnoredFiles: extracted.skippedIgnoredFiles,
          diskBytes: 0,
        }
      }

      log.info("auto-sliced subfolder vector database from existing index", {
        subfolder: normalizedSub,
        sourceId: candidate.id,
        sourceComplete: true,
        extractedFiles: extracted.extractedFiles,
        extractedChunks: extracted.extractedChunks,
      })

      return {
        sliced: true,
        reason: "sliced",
        sourceId: candidate.id,
        sourceName: candidate.name,
        sourceComplete: true,
        extractedFiles: extracted.extractedFiles,
        extractedChunks: extracted.extractedChunks,
        skippedIgnoredFiles: extracted.skippedIgnoredFiles,
        diskBytes: extracted.diskBytes,
      }
    }

    if (sawIncompleteSource) {
      return {
        sliced: false,
        reason: "incomplete_source",
        extractedFiles: 0,
        extractedChunks: 0,
        skippedIgnoredFiles: 0,
        diskBytes: 0,
      }
    }

    return {
      sliced: false,
      reason: "no_source",
      extractedFiles: 0,
      extractedChunks: 0,
      skippedIgnoredFiles: 0,
      diskBytes: 0,
    }
  })()

  inFlightAutoSlices.set(targetDbPath, task)
  try {
    return await task
  } finally {
    if (inFlightAutoSlices.get(targetDbPath) === task) {
      inFlightAutoSlices.delete(targetDbPath)
    }
  }
}

export async function mergeVectorDatabases(input: {
  cacheDirectory: string
  lancedbDirectory: string
  workspacePath: string
  name: string
  sources: readonly MergeSourceDescriptor[]
  mode: "virtual" | "physical"
}): Promise<MergeDatabaseResult> {
  const { cacheDirectory, lancedbDirectory, workspacePath, sources, mode } = input
  const trimmedName = input.name.trim()
  if (!trimmedName) throw new Error("Merged database name is required.")
  if (sources.length < 2) throw new Error("Select at least 2 databases to merge.")

  const first = sources[0]!
  for (const src of sources.slice(1)) {
    if (src.provider !== first.provider || src.modelId !== first.modelId || src.dimension !== first.dimension) {
      throw new Error(
        `Cannot merge incompatible embedding models: "${first.provider}/${first.modelId} (${first.dimension}d)" vs "${src.provider}/${src.modelId} (${src.dimension}d)".`,
      )
    }
  }

  const profile: EmbeddingProfile = {
    provider: first.provider,
    modelId: first.modelId,
    dimension: first.dimension,
  }

  const resolvedWorkspace = path.resolve(workspacePath)
  for (const src of sources) {
    const srcRel = relativeSubfolder(resolvedWorkspace, src.workspacePath)
    if (!srcRel.inWorkspace) {
      throw new Error(`Cannot merge source "${src.id}" outside workspace "${resolvedWorkspace}".`)
    }
    if (mode === "physical" && src.kind === "virtual") {
      throw new Error(`Cannot directly materialize virtual collection "${src.id}" in a physical merge.`)
    }
    if (mode === "physical" && (!src.dbPath || !(await pathExists(src.dbPath)))) {
      throw new Error(`Source database "${src.id}" has no on-disk LanceDB store to materialize.`)
    }
  }

  const hasWholeWorkspace = sources.some((src) => src.includePaths.length === 0)
  const mergedIncludePaths = hasWholeWorkspace
    ? []
    : (normalizeIncludePaths(sources.flatMap((src) => src.includePaths)) ?? [])

  const now = Date.now()
  const uniqueSeed = JSON.stringify([mode, trimmedName, sources.map((s) => s.id), now])
  const shortId = createHash("sha256").update(uniqueSeed).digest("hex").slice(0, 12)
  const id = `col-${shortId}`

  if (mode === "virtual") {
    const collection: VectorDatabaseCollection = {
      id,
      name: trimmedName,
      workspacePath: resolvedWorkspace,
      kind: "virtual",
      includePaths: mergedIncludePaths,
      sourceIds: sources.map((s) => s.id),
      provider: profile.provider,
      modelId: profile.modelId,
      dimension: profile.dimension,
      createdAt: now,
      updatedAt: now,
    }
    await upsertCollection(cacheDirectory, collection)
    return { collection, mergedChunks: 0, mergedFiles: 0, diskBytes: 0 }
  }

  // Physical merged copy: stage into a temporary directory and atomically move into targetDbPath
  // on success so failed merges never leave corrupt/partial directories on disk.
  const dbName = `merged-${slugify(trimmedName)}-${shortId}-${getEmbeddingProfileKey(profile)}`
  const targetDbPath = resolveContainedDbPath(lancedbDirectory, dbName)
  if (!targetDbPath) {
    throw new Error(`Invalid merged database name: ${dbName}`)
  }
  const targetCachePath = path.join(cacheDirectory, `merged-cache-${id}.json`)
  await fs.mkdir(lancedbDirectory, { recursive: true })
  await fs.mkdir(cacheDirectory, { recursive: true })

  const stagingDbPath = path.join(lancedbDirectory, `.staging-${dbName}-${process.pid}-${randomUUID()}.tmp`)
  await fs.mkdir(stagingDbPath, { recursive: true })

  const lancedb = await loadLanceDB()
  let dstDb: Awaited<ReturnType<typeof lancedb.connect>> | null = null
  const seenFiles = new Set<string>()
  const mergedCache: Record<string, string> = {}
  let mergedChunks = 0

  try {
    dstDb = await lancedb.connect(stagingDbPath)
    let dstTable: any = null
    let pending: Array<{
      id: string
      vector: number[]
      filePath: string
      fileHash: string
      codeChunk: string
      startLine: number
      endLine: number
    }> = []

    const flush = async () => {
      if (pending.length === 0 || !dstDb) return
      if (!dstTable) {
        dstTable = await dstDb.createTable("vector", pending)
      } else {
        await dstTable.add(pending)
      }
      mergedChunks += pending.length
      pending = []
    }

    for (const src of sources) {
      if (!src.dbPath || !(await pathExists(src.dbPath))) {
        throw new Error(`Source database "${src.id}" has no on-disk LanceDB store to materialize.`)
      }

      const relPrefix = src.kind === "unit" && src.includePaths.length === 1 ? `${src.includePaths[0]}/` : ""

      const srcDb = await lancedb.connect(src.dbPath)
      const filesFromThisSource = new Set<string>()
      try {
        const tables = await srcDb.tableNames()
        if (tables.includes("vector")) {
          const srcTable = await srcDb.openTable("vector")
          for await (const batch of srcTable.query()) {
            const rows = batch.toArray() as Array<Record<string, unknown>>
            for (const row of rows) {
              const rawPath = typeof row.filePath === "string" ? toPosix(row.filePath) : ""
              if (!rawPath) continue
              // Unit databases always store paths relative to their unitDir (<workspace>/<includePath>),
              // so always prepend relPrefix (e.g. app/app/main.ts stays app/app/main.ts).
              const wsRelPath = relPrefix ? `${relPrefix}${rawPath}` : rawPath
              if (seenFiles.has(wsRelPath)) continue
              const vector = toPlainVector(row.vector)
              if (vector.length !== profile.dimension) continue
              filesFromThisSource.add(wsRelPath)
              const pointId = uuidv5(`${src.id}:${wsRelPath}:${String(row.id)}`, QDRANT_CODE_BLOCK_NAMESPACE)
              pending.push({
                id: pointId,
                vector,
                filePath: wsRelPath,
                fileHash: String(row.fileHash ?? ""),
                codeChunk: String(row.codeChunk ?? ""),
                startLine: Number(row.startLine ?? 0),
                endLine: Number(row.endLine ?? 0),
              })
              if (pending.length >= STREAM_WRITE_BATCH_SIZE) {
                await flush()
              }
            }
          }
        }
      } finally {
        await Promise.resolve(srcDb.close()).catch(() => undefined)
      }

      for (const f of filesFromThisSource) seenFiles.add(f)

      if (src.cachePath && (await pathExists(src.cachePath))) {
        try {
          const parsed = JSON.parse(await fs.readFile(src.cachePath, "utf-8")) as Record<string, string>
          for (const [k, v] of Object.entries(parsed)) {
            if (!(k in mergedCache)) mergedCache[k] = v
          }
        } catch {
          // ignore unreadable cache
        }
      }
    }

    await flush()

    await finalizeVectorDatabaseTables({
      dstDb,
      dstTable,
      profile,
      workspacePath: resolvedWorkspace,
      markComplete: true,
    })
  } catch (err) {
    await Promise.resolve(dstDb?.close()).catch(() => undefined)
    dstDb = null
    await fs.rm(stagingDbPath, { recursive: true, force: true }).catch(() => undefined)
    throw err
  } finally {
    if (dstDb) {
      await Promise.resolve(dstDb.close()).catch(() => undefined)
    }
  }

  if (await pathExists(targetDbPath)) {
    await fs.rm(targetDbPath, { recursive: true, force: true })
  }
  await fs.rename(stagingDbPath, targetDbPath)

  await writeAtomicJson(targetCachePath, mergedCache)

  const collection: VectorDatabaseCollection = {
    id,
    name: trimmedName,
    workspacePath: resolvedWorkspace,
    kind: "physical",
    includePaths: mergedIncludePaths,
    dbName,
    sourceIds: sources.map((s) => s.id),
    provider: profile.provider,
    modelId: profile.modelId,
    dimension: profile.dimension,
    watcherMode: "manual",
    createdAt: now,
    updatedAt: now,
  }
  await upsertCollection(cacheDirectory, collection)
  const diskBytes = (await getDirectorySize(targetDbPath)).bytes

  return {
    collection,
    mergedChunks,
    mergedFiles: seenFiles.size,
    diskBytes,
  }
}
