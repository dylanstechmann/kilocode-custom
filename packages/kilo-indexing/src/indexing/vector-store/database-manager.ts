import { createHash, randomUUID } from "crypto"
import fs from "fs/promises"
import path from "path"
import pLimit from "p-limit"
import { v5 as uuidv5 } from "uuid"
import { normalizeFileExtensions, normalizeIncludePaths, type IndexingWatcherMode } from "../../config"
import { FileIgnore } from "../../file/ignore"
import { Log } from "../../util/log"
import { LANCEDB_CLEANUP_RETENTION_MS, QDRANT_CODE_BLOCK_NAMESPACE } from "../constants"
import { computeCacheFilename } from "../cache-manager"
import { getEmbeddingProfileKey, type EmbeddingProfile } from "../embedding-profile"
import type { EmbedderProvider } from "../interfaces/manager"
import { loadIgnore } from "../shared/load-ignore"
import { loadLanceDB } from "./lancedb-loader"
import { computeLanceDBName } from "./lancedb-vector-store"

const log = Log.create({ service: "vector-db-manager" })
const COLLECTIONS_FILE = "collections.json"
const STREAM_WRITE_BATCH_SIZE = 1_000
const DELETE_PATH_CHUNK_SIZE = 200
const STAT_CONCURRENCY = 16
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
  reason: "sliced" | "target_exists" | "no_source" | "empty_slice"
  sourceId?: string
  sourceName?: string
  sourceComplete?: boolean
  extractedFiles: number
  extractedChunks: number
  skippedIgnoredFiles: number
  diskBytes: number
}

const inFlightAutoSlices = new Map<string, Promise<AutoSliceSubfolderResult>>()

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

export async function getDirectorySize(dir: string): Promise<{ bytes: number; mtimeMs: number }> {
  let bytes = 0
  let mtimeMs = 0
  try {
    const rootStat = await fs.stat(dir)
    mtimeMs = rootStat.mtimeMs
    if (!rootStat.isDirectory()) return { bytes: rootStat.size, mtimeMs }
  } catch {
    return { bytes: 0, mtimeMs: 0 }
  }

  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(full)
          bytes += st.size
          if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs
        } catch {
          // ignore concurrent unlink
        }
      }
    }
  }
  return { bytes, mtimeMs }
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
} | null> {
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath)
  try {
    const tables = await db.tableNames()
    if (!tables.includes("vector") && !tables.includes("metadata")) return null

    const meta: Record<string, string> = {}
    if (tables.includes("metadata")) {
      try {
        const metaTable = await db.openTable("metadata")
        const rows = await metaTable.query().toArray()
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
    if (tables.includes("vector")) {
      try {
        const vecTable = await db.openTable("vector")
        chunkCount = await vecTable.countRows()
      } catch (err) {
        log.warn("failed to count LanceDB vector rows", { dbPath, err })
      }
    }

    const provider: EmbedderProvider = isValidProvider(meta.embedding_provider) ? meta.embedding_provider : "openai"
    const modelId = meta.embedding_model_id ?? ""
    const dimRaw = Number(meta.embedding_dimension ?? meta.vector_size ?? 0)
    const dimension = Number.isFinite(dimRaw) && dimRaw > 0 ? Math.round(dimRaw) : 0
    const complete = meta.indexing_complete === "true"
    const workspacePath = meta.workspace_path?.trim() || undefined

    return { provider, modelId, dimension, complete, workspacePath, chunkCount }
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
}

type CachedCount = {
  stamp: string
  count: number
}

const dbSnapshotCache = new Map<string, CachedDbSnapshot>()
const fileCountCache = new Map<string, CachedCount>()
const discoveryInFlight = new Map<string, Promise<VectorDatabaseInfo[]>>()

export function invalidateVectorDatabaseCache(dbPath?: string): void {
  if (!dbPath) {
    dbSnapshotCache.clear()
    fileCountCache.clear()
    return
  }
  const resolved = path.resolve(dbPath)
  dbSnapshotCache.delete(resolved)
  fileCountCache.delete(resolved)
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
}> {
  const key = path.resolve(dbPath)
  const stamp = await dbStamp(dbPath)
  const cached = dbSnapshotCache.get(key)
  if (cached && cached.stamp === stamp) {
    return { meta: cached.meta, sizeInfo: cached.sizeInfo }
  }
  const [meta, sizeInfo] = await Promise.all([
    readLanceMetadataAndCounts(dbPath).catch(() => null),
    getDirectorySize(dbPath),
  ])
  dbSnapshotCache.set(key, { stamp, meta, sizeInfo })
  return { meta, sizeInfo }
}

async function countCacheFilesCached(cachePath: string | undefined): Promise<number> {
  if (!cachePath) return 0
  const key = path.resolve(cachePath)
  const stamp = await statStamp(cachePath)
  if (stamp === "-") {
    fileCountCache.delete(key)
    return 0
  }
  const cached = fileCountCache.get(key)
  if (cached && cached.stamp === stamp) return cached.count
  const count = await countCacheFiles(cachePath)
  fileCountCache.set(key, { stamp, count })
  return count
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

export async function discoverVectorDatabases(input: {
  cacheDirectory: string
  lancedbDirectory: string
  workspacePath: string
  extraKnownPaths?: readonly string[]
}): Promise<VectorDatabaseInfo[]> {
  const extraKey = (input.extraKnownPaths ?? [])
    .map((p) => path.resolve(p))
    .sort()
    .join("\0")
  const flightKey = `${path.resolve(input.cacheDirectory)}\0${path.resolve(input.lancedbDirectory)}\0${path.resolve(input.workspacePath)}\0${extraKey}`
  const existing = discoveryInFlight.get(flightKey)
  if (existing) return existing
  const promise = runDiscoverVectorDatabases(input).finally(() => {
    if (discoveryInFlight.get(flightKey) === promise) discoveryInFlight.delete(flightKey)
  })
  discoveryInFlight.set(flightKey, promise)
  return promise
}

async function runDiscoverVectorDatabases(input: {
  cacheDirectory: string
  lancedbDirectory: string
  workspacePath: string
  extraKnownPaths?: readonly string[]
}): Promise<VectorDatabaseInfo[]> {
  const { cacheDirectory, lancedbDirectory, workspacePath } = input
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
  const unitsByKey = new Map<string, VectorDatabaseInfo>()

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

    const { meta, sizeInfo } = await inspectDbCached(dbPath)
    const provider: EmbedderProvider = meta?.provider ?? "openai"
    const modelId = meta?.modelId ?? ""
    const dimension = meta?.dimension ?? 0
    const profile: EmbeddingProfile | undefined = dimension > 0 ? { provider, modelId, dimension } : undefined

    const physicalCol = physicalByDbName.get(dbName)
    if (physicalCol) {
      const cachePath = path.join(cacheDirectory, `merged-cache-${physicalCol.id}.json`)
      const hasCache = await pathExists(cachePath)
      const fileCount = hasCache ? await countCacheFilesCached(cachePath) : 0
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
    const fileCount = await countCacheFilesCached(cachePath)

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
    }
    return {
      info,
      unitKey:
        resolvedUnitDir && profile ? `${path.resolve(resolvedUnitDir)}\0${getEmbeddingProfileKey(profile)}` : undefined,
    }
  })

  const liveDbPaths = new Set<string>()
  for (const item of inspected) {
    if (!item) continue
    if (item.info.dbPath) liveDbPaths.add(path.resolve(item.info.dbPath))
    results.push(item.info)
    if (item.unitKey) unitsByKey.set(item.unitKey, item.info)
  }
  const resolvedRoot = path.resolve(lancedbDirectory)
  for (const cachedKey of dbSnapshotCache.keys()) {
    if (path.dirname(cachedKey) === resolvedRoot && !liveDbPaths.has(cachedKey)) {
      dbSnapshotCache.delete(cachedKey)
    }
  }

  for (const col of collections) {
    if (col.kind === "physical") {
      // If a physical collection's on-disk directory was deleted externally, still surface it cleanly.
      if (!results.some((r) => r.id === col.id)) {
        results.push({
          id: col.id,
          name: col.name,
          kind: "physical",
          workspacePath: col.workspacePath,
          includePaths: col.includePaths,
          isWholeWorkspace: col.includePaths.length === 0,
          dbName: col.dbName,
          dbPath: col.dbName ? resolveContainedDbPath(lancedbDirectory, col.dbName) : undefined,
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

    // Virtual collection: aggregate metrics from constituent unit stores (zero duplicate disk space).
    const profileKey = getEmbeddingProfileKey({
      provider: col.provider,
      modelId: col.modelId,
      dimension: col.dimension,
    })
    const unitDirs =
      col.includePaths.length === 0
        ? [path.resolve(col.workspacePath)]
        : col.includePaths.map((sub) => path.resolve(col.workspacePath, sub))
    let chunkCount = 0
    let fileCount = 0
    let diskBytes = 0
    let allComplete = unitDirs.length > 0
    let latestUpdate = col.updatedAt
    for (const uDir of unitDirs) {
      const unit = unitsByKey.get(`${uDir}\0${profileKey}`)
      if (!unit) {
        allComplete = false
        continue
      }
      chunkCount += unit.chunkCount
      fileCount += unit.fileCount
      diskBytes += unit.diskBytes
      if (!unit.complete) allComplete = false
      if (unit.updatedAt > latestUpdate) latestUpdate = unit.updatedAt
    }

    results.push({
      id: col.id,
      name: col.name,
      kind: "virtual",
      workspacePath: col.workspacePath,
      includePaths: col.includePaths,
      isWholeWorkspace: col.includePaths.length === 0,
      provider: col.provider,
      modelId: col.modelId,
      dimension: col.dimension,
      complete: allComplete,
      chunkCount,
      fileCount,
      diskBytes,
      updatedAt: latestUpdate,
      watcherMode: col.watcherMode,
      sourceIds: col.sourceIds,
      inWorkspace: path.resolve(col.workspacePath) === path.resolve(workspacePath),
    })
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
): Promise<CompactDatabaseResult> {
  const before = (await getDirectorySize(dbPath)).bytes
  if (!(await pathExists(dbPath))) {
    return { beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 }
  }
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath)
  try {
    const tables = await db.tableNames()
    const cutoff = new Date(Date.now() - Math.max(0, retentionMs))
    for (const tableName of ["vector", "metadata"]) {
      if (!tables.includes(tableName)) continue
      const table = await db.openTable(tableName)
      await table.optimize({ cleanupOlderThan: cutoff, deleteUnverified: false })
    }
  } finally {
    await Promise.resolve(db.close()).catch(() => undefined)
  }
  const after = (await getDirectorySize(dbPath)).bytes
  invalidateVectorDatabaseCache(dbPath)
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
}): Promise<PruneDatabaseResult> {
  const { dbPath, cachePath, unitDir, ancestorRoot, retentionMs = LANCEDB_CLEANUP_RETENTION_MS } = input
  const before = (await getDirectorySize(dbPath)).bytes
  if (!(await pathExists(dbPath))) {
    return { removedFiles: 0, removedChunks: 0, beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 }
  }

  const ignore = await loadIgnore(unitDir, ancestorRoot)
  const lancedb = await loadLanceDB()
  const db = await lancedb.connect(dbPath)
  const statLimiter = pLimit(STAT_CONCURRENCY)
  let removedFiles = 0
  let removedChunks = 0

  try {
    const tables = await db.tableNames()
    if (tables.includes("vector")) {
      const table = await db.openTable("vector")
      const totalBefore = await table.countRows()
      const fileSet = new Set<string>()
      for await (const batch of table.query().select(["filePath"])) {
        const rows = batch.toArray() as Array<{ filePath?: unknown }>
        for (const row of rows) {
          if (typeof row.filePath === "string" && row.filePath.length > 0) {
            fileSet.add(row.filePath)
          }
        }
      }

      const stalePaths: string[] = []
      await Promise.all(
        [...fileSet].map((relRaw) =>
          statLimiter(async () => {
            const posixRel = toPosix(relRaw).replace(/^\.\//, "")
            if (FileIgnore.match(posixRel) || ignore.ignores(posixRel)) {
              stalePaths.push(relRaw)
              return
            }
            const absPath = path.resolve(unitDir, posixRel)
            const exists = await pathExists(absPath)
            if (!exists) {
              stalePaths.push(relRaw)
            }
          }),
        ),
      )

      removedFiles = stalePaths.length
      for (let i = 0; i < stalePaths.length; i += DELETE_PATH_CHUNK_SIZE) {
        const chunk = stalePaths.slice(i, i + DELETE_PATH_CHUNK_SIZE)
        const escaped = chunk.map((fp) => `'${escapeSql(fp)}'`).join(", ")
        await table.delete(`\`filePath\` IN (${escaped})`)
      }

      const totalAfter = await table.countRows()
      removedChunks = Math.max(0, totalBefore - totalAfter)

      const cutoff = new Date(Date.now() - Math.max(0, retentionMs))
      await table.optimize({ cleanupOlderThan: cutoff, deleteUnverified: false })
      if (tables.includes("metadata")) {
        const metaTable = await db.openTable("metadata")
        await metaTable.optimize({ cleanupOlderThan: cutoff, deleteUnverified: false })
      }

      if (cachePath && (await pathExists(cachePath))) {
        try {
          const raw = await fs.readFile(cachePath, "utf-8")
          const cache = JSON.parse(raw) as Record<string, string>
          let changed = false
          await Promise.all(
            Object.keys(cache).map((key) =>
              statLimiter(async () => {
                const rel = toPosix(path.relative(unitDir, key))
                const outside = rel.startsWith("../") || path.isAbsolute(rel)
                if (outside || FileIgnore.match(rel) || ignore.ignores(rel) || !(await pathExists(key))) {
                  delete cache[key]
                  changed = true
                }
              }),
            ),
          )
          if (changed) {
            await writeAtomicJson(cachePath, cache)
          }
        } catch (err) {
          log.warn("failed to prune hash cache JSON", { cachePath, err })
        }
      }
    }
  } finally {
    await Promise.resolve(db.close()).catch(() => undefined)
  }

  const after = (await getDirectorySize(dbPath)).bytes
  invalidateVectorDatabaseCache(dbPath)
  if (cachePath) invalidateVectorDatabaseCache(cachePath)
  return {
    removedFiles,
    removedChunks,
    beforeBytes: before,
    afterBytes: after,
    reclaimedBytes: Math.max(0, before - after),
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

  // Atomically replace targetDbPath with the fully written staging directory.
  if (await pathExists(targetDbPath)) {
    await fs.rm(targetDbPath, { recursive: true, force: true })
  }
  await fs.rename(stagingDbPath, targetDbPath)
  invalidateVectorDatabaseCache(targetDbPath)
  invalidateVectorDatabaseCache(targetCachePath)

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

  await writeAtomicJson(targetCachePath, extractedCache)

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

    // 3. Pick the first matching, populated source DB and slice locally.
    for (const candidate of candidates) {
      if (!(await pathExists(path.join(candidate.dbPath, "vector.lance")))) continue
      const meta = await readLanceMetadataAndCounts(candidate.dbPath).catch(() => null)
      if (!meta || meta.chunkCount <= 0) continue
      if (!matchesEmbeddingProfile(meta, input.profile)) continue

      const extracted = await extractSubfolderDatabase({
        sourceDbPath: candidate.dbPath,
        sourceCachePath: candidate.cachePath,
        workspacePath: candidate.sourceBaseDir,
        subfolder: candidate.relativeSlice,
        targetCacheDirectory: input.cacheDirectory,
        targetLancedbDirectory: input.lancedbDirectory,
        profile: input.profile,
        applyIgnore: true,
        markComplete: meta.complete,
        fileExtensions: input.fileExtensions,
        skipIfEmpty: !meta.complete,
        ancestorRoot: workspaceRoot,
      })

      if (extracted.extractedChunks === 0 && !meta.complete) {
        return {
          sliced: false,
          reason: "empty_slice",
          sourceId: candidate.id,
          sourceName: candidate.name,
          sourceComplete: false,
          extractedFiles: 0,
          extractedChunks: 0,
          skippedIgnoredFiles: extracted.skippedIgnoredFiles,
          diskBytes: 0,
        }
      }

      log.info("auto-sliced subfolder vector database from existing index", {
        subfolder: normalizedSub,
        sourceId: candidate.id,
        sourceComplete: meta.complete,
        extractedFiles: extracted.extractedFiles,
        extractedChunks: extracted.extractedChunks,
      })

      return {
        sliced: true,
        reason: "sliced",
        sourceId: candidate.id,
        sourceName: candidate.name,
        sourceComplete: meta.complete,
        extractedFiles: extracted.extractedFiles,
        extractedChunks: extracted.extractedChunks,
        skippedIgnoredFiles: extracted.skippedIgnoredFiles,
        diskBytes: extracted.diskBytes,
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
