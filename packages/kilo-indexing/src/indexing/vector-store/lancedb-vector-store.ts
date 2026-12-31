import { createHash } from "crypto"
import * as path from "path"
import type { Connection, Table, VectorQuery } from "@lancedb/lancedb"
import type {
  EndBulkWriteOptions,
  IndexingStoreState,
  IVectorStore,
  MaintainTablesOptions,
  MaintainTablesResult,
  UpsertPointsOptions,
} from "../interfaces/vector-store"
import type { Payload, VectorStoreSearchResult } from "../interfaces"
import {
  DEFAULT_MAX_SEARCH_RESULTS,
  DEFAULT_SEARCH_MIN_SCORE,
  LANCEDB_BULK_COMPACT_EVERY_WRITES,
  LANCEDB_CLEANUP_RETENTION_MS,
  LANCEDB_COMPACT_EVERY_WRITES,
} from "../constants"
import fs from "fs"
import { Log } from "../../util/log"
import { getEmbeddingProfileKey, type EmbeddingProfile } from "../embedding-profile"
import { sanitizeShortError } from "../shared/validation-helpers"
import { loadLanceDB } from "./lancedb-loader"
import { getDirectorySize } from "./directory-size"
import { findStaleVectorPaths } from "./stale-paths"

const log = Log.create({ service: "lancedb-store" })

export type LanceNativeLane = "high" | "normal" | "low"

/**
 * Canonical path for lock keys, LRU keys, and live-store matching so symlink aliases never split locks.
 * Falls back to fs.realpathSync and then path.resolve when the target does not exist yet.
 */
export function canonicalDbPath(p: string): string {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    try {
      return fs.realpathSync(resolved)
    } catch {
      return resolved
    }
  }
}

type NativeJob<T = unknown> = {
  run: () => Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

type NativeLaneQueue = {
  high: Array<NativeJob<any>>
  normal: Array<NativeJob<any>>
  low: Array<NativeJob<any>>
  running: boolean
  normalStreak: number
}

// Serializes native LanceDB work per database directory across three priority lanes.
// One drain loop per key runs a single callback at a time and picks the next lane
// only after the previous callback settles (never preempts a running native commit).
const nativeQueues = new Map<string, NativeLaneQueue>()

function nextNativeJob(state: NativeLaneQueue): NativeJob | undefined {
  if (state.high.length > 0) {
    state.normalStreak = 0
    return state.high.shift()
  }
  if (state.low.length > 0 && state.normalStreak >= 10) {
    state.normalStreak = 0
    return state.low.shift()
  }
  if (state.normal.length > 0) {
    state.normalStreak += 1
    return state.normal.shift()
  }
  if (state.low.length > 0) {
    state.normalStreak = 0
    return state.low.shift()
  }
  return undefined
}

async function drainNative(key: string, state: NativeLaneQueue): Promise<void> {
  for (;;) {
    const job = nextNativeJob(state)
    if (!job) {
      // Mark idle and drop the map entry synchronously before returning so a new
      // enqueue always starts a fresh drain and never overlaps this one.
      state.running = false
      if (nativeQueues.get(key) === state) nativeQueues.delete(key)
      return
    }
    try {
      const value = await job.run()
      job.resolve(value)
    } catch (err) {
      job.reject(err)
    }
  }
}

function native<T>(rawKey: string, run: () => Promise<T>, lane: LanceNativeLane = "normal"): Promise<T> {
  const key = canonicalDbPath(rawKey)
  let state = nativeQueues.get(key)
  if (!state) {
    state = { high: [], normal: [], low: [], running: false, normalStreak: 0 }
    nativeQueues.set(key, state)
  }
  const target = state
  const deferred = Promise.withResolvers<T>()
  target[lane].push({ run, resolve: deferred.resolve, reject: deferred.reject })
  if (!target.running) {
    target.running = true
    void drainNative(key, target)
  }
  return deferred.promise
}

/**
 * Runs `run` on the per-key native lane queue (`"high"` search, `"normal"` writes, `"low"` maintenance).
 *
 * NON-REENTRANT: callbacks must ONLY call raw LanceDB APIs. They must never call `withNativeLock`,
 * `native`, or `LanceDBVectorStore` methods (`search`, `maintainTables`, `optimizeTable`, `initialize`, etc.)
 * that themselves acquire the lock for the same key — doing so deadlocks permanently.
 */
export function withNativeLock<T>(key: string, lane: LanceNativeLane, run: () => Promise<T>): Promise<T> {
  return native(key, run, lane)
}

function corrupt(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes("Invalid range 0..0 for object of size 0 bytes")
}

const SCHEMA = "2"
const KEY = {
  schema: "index_schema",
  size: "vector_size",
  complete: "indexing_complete",
  provider: "embedding_provider",
  model: "embedding_model_id",
  dimension: "embedding_dimension",
  workspace: "workspace_path",
  incompleteFiles: "incomplete_files",
  lastScanError: "last_scan_error",
}

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''")
}

function escapeSqlLikePattern(pattern: string): string {
  let escaped = escapeSqlString(pattern)
  escaped = escaped.replace(/\\/g, "\\\\")
  escaped = escaped.replace(/%/g, "\\%").replace(/_/g, "\\_")
  return escaped
}

/**
 * Non-locking raw LanceDB vector query + row mapping. Callers must hold the native lock if serialization is needed.
 * Never adds `.select()` so returned row fields match `LanceDBVectorStore.search` on both real tables and mocks.
 */
async function runLanceVectorQuery(
  table: Table,
  queryVector: number[],
  directoryPrefix: string | undefined,
  minScore: number,
  maxResults: number,
): Promise<VectorStoreSearchResult[]> {
  // Build filter condition with directory boundary matching so `proj` does not match `proj-2/foo.ts`.
  let filter = ""
  if (directoryPrefix) {
    const trimmed = directoryPrefix.replace(/^(?:\.[\\/])+/, "").replace(/[\\/]+$/, "")
    if (trimmed && trimmed !== ".") {
      const escapedExact = escapeSqlString(trimmed)
      const escapedLike = escapeSqlLikePattern(trimmed)
      filter = `(\`filePath\` = '${escapedExact}' OR \`filePath\` LIKE '${escapedLike}/%' OR \`filePath\` LIKE '${escapedLike}\\\\%')`
    }
  }

  let searchQuery = (await table.search(queryVector)) as VectorQuery
  if (filter !== "") {
    searchQuery = searchQuery.where(filter)
  }
  searchQuery = searchQuery
    .distanceType("cosine")
    .distanceRange(0, 1 - minScore)
    .limit(maxResults)

  const list = await searchQuery.toArray()
  return list.map((result: any) => ({
    id: result.id,
    score: 1 - result._distance, // Convert distance to similarity score
    payload: {
      filePath: result.filePath,
      fileHash: result.fileHash,
      codeChunk: result.codeChunk,
      startLine: result.startLine,
      endLine: result.endLine,
    } as Payload,
  }))
}

export type ReadOnlySearchOptions = {
  dbPath: string
  queryVector: number[]
  directoryPrefix?: string
  minScore: number
  maxResults: number
  allowPartial?: boolean
  expectedProfile?: { provider: string; modelId: string; dimension: number }
}

type ReadOnlyHandle = {
  db: Connection
  vectorTable: Table
  metadataTable: Table
  dbPath: string
}

const READ_ONLY_LRU_MAX = 8
const readOnlyLru = new Map<string, ReadOnlyHandle>()

class RetryReadOnlyHandleError extends Error {
  constructor(readonly handle: ReadOnlyHandle) {
    super("Stale read-only LanceDB handle; retry with fresh connection")
    this.name = "RetryReadOnlyHandleError"
  }
}

async function closeReadOnlyHandle(entry: ReadOnlyHandle): Promise<void> {
  await Promise.resolve(entry.db.close()).catch((err) => {
    log.warn("failed to close evicted read-only LanceDB handle", { dbPath: entry.dbPath, err })
  })
}

function evictReadOnlyHandle(entry: ReadOnlyHandle): void {
  if (readOnlyLru.get(entry.dbPath) === entry) readOnlyLru.delete(entry.dbPath)
}

/**
 * Side-effect-free vector search against a LanceDB store on disk for worker-thread federation.
 * Never creates directories/tables, never marks metadata, never resets/deletes corrupt stores.
 * Keeps a bounded LRU (8) of standalone open connections in this realm, separate from live store handles.
 */
export async function searchLanceDbStoreReadOnly(opts: ReadOnlySearchOptions): Promise<VectorStoreSearchResult[]> {
  const dbPath = canonicalDbPath(opts.dbPath)
  if (
    !fs.existsSync(dbPath) ||
    !fs.existsSync(path.join(dbPath, "vector.lance")) ||
    !fs.existsSync(path.join(dbPath, "metadata.lance"))
  ) {
    return []
  }
  if (!Array.isArray(opts.queryVector) || opts.queryVector.length === 0) return []
  if (opts.expectedProfile && opts.queryVector.length !== opts.expectedProfile.dimension) return []

  for (let attempt = 0; attempt < 2; attempt++) {
    const evictedOverflow: ReadOnlyHandle[] = []
    const toCloseAfter: ReadOnlyHandle[] = []
    const closedHandles = new Set<ReadOnlyHandle>()
    let current: ReadOnlyHandle | undefined
    const closeOnce = async (entry: ReadOnlyHandle) => {
      if (closedHandles.has(entry)) return
      closedHandles.add(entry)
      await withNativeLock(entry.dbPath, "normal", () => closeReadOnlyHandle(entry)).catch(() => undefined)
    }

    try {
      const results = await withNativeLock(dbPath, "high", async () => {
        let entry = readOnlyLru.get(dbPath)
        let openedHere = false

        if (!entry) {
          const lancedb = await loadLanceDB()
          const db = await lancedb.connect(dbPath, { readConsistencyInterval: 0 })
          try {
            const vectorTable = await db.openTable("vector")
            const metadataTable = await db.openTable("metadata")
            entry = { db, vectorTable, metadataTable, dbPath }
          } catch (openErr) {
            await Promise.resolve(db.close()).catch(() => undefined)
            throw openErr
          }
          openedHere = true
          readOnlyLru.set(dbPath, entry)
          // Enforce LRU cap by insertion order (oldest keys first); close handles outside this lock.
          while (readOnlyLru.size > READ_ONLY_LRU_MAX) {
            const oldestKey = readOnlyLru.keys().next().value as string | undefined
            if (oldestKey === undefined) break
            const victim = readOnlyLru.get(oldestKey)
            readOnlyLru.delete(oldestKey)
            if (victim) evictedOverflow.push(victim)
          }
        } else {
          // Refresh recency on cache hit.
          readOnlyLru.delete(dbPath)
          readOnlyLru.set(dbPath, entry)
        }

        current = entry

        try {
          if (typeof entry.vectorTable.checkoutLatest === "function") await entry.vectorTable.checkoutLatest()
          if (typeof entry.metadataTable.checkoutLatest === "function") {
            await entry.metadataTable.checkoutLatest()
          }
        } catch (checkoutErr) {
          evictReadOnlyHandle(entry)
          if (!openedHere && attempt === 0) {
            throw new RetryReadOnlyHandleError(entry)
          }
          toCloseAfter.push(entry)
          throw checkoutErr
        }

        const metaMap: Record<string, string> = {}
        try {
          const rows = (await entry.metadataTable.query().toArray()) as Array<{ key?: unknown; value?: unknown }>
          for (const row of rows) {
            if (typeof row.key === "string" && row.value !== undefined) {
              metaMap[row.key] = String(row.value)
            }
          }
        } catch (metaErr) {
          log.warn("read-only metadata read failed; skipping store", {
            dbPath,
            error: metaErr instanceof Error ? metaErr.message : String(metaErr),
          })
          evictReadOnlyHandle(entry)
          toCloseAfter.push(entry)
          return [] as VectorStoreSearchResult[]
        }

        let metaOk = metaMap[KEY.schema] === SCHEMA && (opts.allowPartial === true || metaMap[KEY.complete] === "true")
        if (metaOk && opts.expectedProfile) {
          const expected = opts.expectedProfile
          metaOk =
            metaMap[KEY.provider] === expected.provider &&
            metaMap[KEY.model] === expected.modelId &&
            Number(metaMap[KEY.dimension] || metaMap[KEY.size]) === expected.dimension &&
            opts.queryVector.length === expected.dimension
        }
        if (!metaOk) {
          evictReadOnlyHandle(entry)
          toCloseAfter.push(entry)
          return [] as VectorStoreSearchResult[]
        }

        return await runLanceVectorQuery(
          entry.vectorTable,
          opts.queryVector,
          opts.directoryPrefix,
          opts.minScore,
          opts.maxResults,
        )
      })

      // Close evicted/invalid standalone handles outside the main high lock, each under its own lock.
      for (const old of evictedOverflow) {
        await closeOnce(old)
      }
      for (const old of toCloseAfter) {
        await closeOnce(old)
      }
      return results
    } catch (err) {
      // Drain any handles collected before the error outside the failed lock.
      for (const old of evictedOverflow) {
        await closeOnce(old)
      }
      for (const old of toCloseAfter) {
        await closeOnce(old)
      }

      if (err instanceof RetryReadOnlyHandleError && attempt === 0) {
        // Close stale handle outside lock under its own normal lock, then reopen fresh on next iteration.
        await closeOnce(err.handle)
        continue
      }

      if (current) {
        // Only touch our standalone LRU handle; never close live LancedBVectorStore manager handles.
        evictReadOnlyHandle(current)
        await closeOnce(current)
      }
      log.warn("read-only LanceDB vector search skipped store after error", {
        dbPath,
        error: err instanceof Error ? err.message : String(err),
      })
      return []
    }
  }

  return []
}

export function computeLanceDBName(workspacePath: string, profile?: EmbeddingProfile): string {
  const basename = path.basename(workspacePath)
  // Keep independent indexes so changing embedders never destroys the previous model's work.
  const hash = createHash("sha256").update(workspacePath).digest("hex")
  const key = profile ? `-${getEmbeddingProfileKey(profile)}` : ""
  return `${basename}-${hash.substring(0, 16)}${key}`
}

/**
 * Local implementation of the vector store using LanceDB
 */
export class LanceDBVectorStore implements IVectorStore {
  private readonly vectorSize: number
  private readonly dbPath: string
  private readonly workspacePath: string
  private readonly profile: EmbeddingProfile
  private db: Connection | null = null
  private table: Table | null = null
  private readonly vectorTableName = "vector"
  private readonly metadataTableName = "metadata"
  private lancedbModule: any = null
  private _writesSinceCompact = 0
  private _bulkDepth = 0
  private _corruptDetected = false
  private compacting = false
  private compactQueued = false
  private pending: Promise<void> = Promise.resolve()

  constructor(
    workspacePath: string,
    vectorSize: number,
    dbDirectory: string,
    profile?: EmbeddingProfile,
    dbNameOverride?: string,
  ) {
    this.vectorSize = vectorSize
    this.workspacePath = workspacePath
    this.profile =
      profile ??
      ({
        provider: "openai",
        modelId: "",
        dimension: vectorSize,
      } as EmbeddingProfile)
    const dbName = dbNameOverride ?? computeLanceDBName(workspacePath, profile)
    // Set up database path (normalized so native lock keys match path.resolve(dbPath) callers)
    this.dbPath = path.resolve(dbDirectory, dbName)
  }

  get databasePath(): string {
    return canonicalDbPath(this.dbPath)
  }

  /**
   * Dynamically loads the LanceDB module.
   * @returns The LanceDB module.
   */
  private async loadLanceDBModule(): Promise<any> {
    if (this.lancedbModule) {
      return this.lancedbModule
    }

    try {
      this.lancedbModule = await loadLanceDB()
      return this.lancedbModule
    } catch (error: unknown) {
      log.error("Failed to load LanceDB module", { error })
      throw new Error(`Failed to load LanceDB module: ${(error as Error).message}`)
    }
  }

  /**
   * Gets or connects to the LanceDB database.
   * @returns The LanceDB connection.
   */
  private async getDb(): Promise<Connection> {
    if (this.db) return this.db

    return native(this.dbPath, async () => {
      if (this.db) return this.db
      const lancedb = await this.loadLanceDBModule()

      if (!fs.existsSync(this.dbPath)) fs.mkdirSync(this.dbPath, { recursive: true })
      this.db = await lancedb.connect(this.dbPath)
      return this.db as Connection
    })
  }

  /**
   * Gets or opens the vector table.
   * @returns The LanceDB table.
   */
  private async getTable(): Promise<Table> {
    if (this.table) {
      return this.table
    }

    const db = await this.getDb()

    try {
      // Try to open existing table
      const table = await native(this.dbPath, () => db.openTable(this.vectorTableName))
      this.table = table
      return table
    } catch (error) {
      // Table doesn't exist, will be created in initialize()
      throw new Error(`Table ${this.vectorTableName} does not exist`)
    }
  }

  /**
   * Creates sample data for the vector table schema.
   * @returns An array containing sample data.
   */
  private _createSampleData() {
    return [
      {
        id: "sample",
        vector: new Array(this.vectorSize).fill(0),
        filePath: "sample",
        fileHash: "sample",
        codeChunk: "sample",
        startLine: 0,
        endLine: 0,
      },
    ]
  }

  /**
   * Creates metadata for the vector size.
   * @returns An array containing metadata.
   */
  private _createMetadataData() {
    return [
      {
        key: KEY.schema,
        value: SCHEMA,
      },
      {
        key: KEY.size,
        value: String(this.vectorSize),
      },
      {
        key: KEY.provider,
        value: this.profile.provider,
      },
      {
        key: KEY.model,
        value: this.profile.modelId,
      },
      {
        key: KEY.dimension,
        value: String(this.profile.dimension),
      },
      {
        key: KEY.workspace,
        value: this.workspacePath,
      },
      {
        key: KEY.complete,
        value: "false",
      },
      {
        key: KEY.incompleteFiles,
        value: "0",
      },
      {
        key: KEY.lastScanError,
        value: "",
      },
    ]
  }

  /**
   * Creates the vector table and deletes the sample data.
   * @param db The LanceDB connection.
   */
  private async _createVectorTable(db: Connection): Promise<void> {
    this.table = await native(this.dbPath, async () => {
      const table = await db.createTable(this.vectorTableName, this._createSampleData())
      await table.delete("id = 'sample'")
      return table
    })
  }

  /**
   * Creates the metadata table.
   * @param db The LanceDB connection.
   */
  private async _createMetadataTable(db: Connection): Promise<void> {
    await native(this.dbPath, () => db.createTable(this.metadataTableName, this._createMetadataData()))
  }

  /**
   * Drops a table if it exists.
   * @param db The LanceDB connection.
   * @param tableName The name of the table to drop.
   */
  private async _dropTableIfExists(db: Connection, tableName: string): Promise<void> {
    await native(this.dbPath, async () => {
      const tableNames = await db.tableNames()
      if (tableNames.includes(tableName)) {
        await db.dropTable(tableName)
      }
    })
  }

  /**
   * Retrieves the stored vector size from the metadata table.
   * @param db The LanceDB connection.
   * @returns The stored vector size, or null if not found.
   */
  private async _getStoredVectorSize(db: Connection): Promise<number | null> {
    const value = await this._getMetadataValue(db, KEY.size)
    if (value === undefined) return null
    const dim = this._parseNumber(value)
    return dim ?? null
  }

  private isValidMetadataKey(key: string): boolean {
    return Object.values(KEY).includes(key as (typeof KEY)[keyof typeof KEY])
  }

  private _parseNumber(value: unknown): number | undefined {
    const dim = Number(value)
    if (!Number.isFinite(dim) || dim <= 0) return undefined
    return dim
  }

  private async _getMetadataValue(db: Connection, key: string): Promise<unknown | undefined> {
    if (!this.isValidMetadataKey(key)) {
      throw new Error(`Invalid metadata key: ${key}`)
    }
    return native(this.dbPath, async () => {
      const metadataTable = await db.openTable(this.metadataTableName)
      const rows = await metadataTable.query().where(`key = '${key}'`).toArray()
      return rows.length > 0 ? rows[0].value : undefined
    })
  }

  private async _getStoredEmbeddingProfile(db: Connection): Promise<EmbeddingProfile | undefined> {
    const provider = await this._getMetadataValue(db, KEY.provider)
    const modelId = await this._getMetadataValue(db, KEY.model)
    const dimension = await this._getMetadataValue(db, KEY.dimension)
    if (typeof provider !== "string" || typeof modelId !== "string") return undefined
    const dim = this._parseNumber(dimension)
    if (!dim) return undefined
    return {
      provider: provider as EmbeddingProfile["provider"],
      modelId,
      dimension: dim,
    }
  }

  private _isEmbeddingProfileMatch(profile: EmbeddingProfile): boolean {
    return (
      profile.provider === this.profile.provider &&
      profile.modelId === this.profile.modelId &&
      profile.dimension === this.profile.dimension
    )
  }

  private async resetCorruptStore(operation: string, error?: unknown): Promise<void> {
    this._corruptDetected = false
    log.warn(`Resetting corrupt LanceDB store after zero-byte error during ${operation}`, {
      workspacePath: this.workspacePath,
      dbPath: this.dbPath,
      error: error instanceof Error ? error.message : error ? String(error) : undefined,
    })
    await this.deleteCollection().catch((deleteErr) => {
      log.warn("Failed to remove corrupt LanceDB directory", {
        workspacePath: this.workspacePath,
        dbPath: this.dbPath,
        error: deleteErr,
      })
    })
  }

  async openExisting(): Promise<void> {
    if (!fs.existsSync(this.dbPath)) throw new Error("Baseline LanceDB store does not exist")

    try {
      const db = await this.getDb()
      const tables = await native(this.dbPath, () => db.tableNames())
      if (!tables.includes(this.vectorTableName) || !tables.includes(this.metadataTableName)) {
        throw new Error("Baseline LanceDB store is incomplete")
      }

      const profile = await this._getStoredEmbeddingProfile(db)
      if (!profile || !this._isEmbeddingProfileMatch(profile)) {
        throw new Error("Baseline LanceDB embedding profile does not match the worktree")
      }

      const schema = await this._getMetadataValue(db, KEY.schema)
      if (String(schema) !== SCHEMA) throw new Error("Baseline LanceDB index schema does not match the worktree")
      const complete = await this._getMetadataValue(db, KEY.complete)
      if (String(complete) !== "true") throw new Error("Baseline LanceDB index is not complete")
      this.table = await native(this.dbPath, () => db.openTable(this.vectorTableName))
      await native(this.dbPath, () => this.table!.countRows())
    } catch (error) {
      if (corrupt(error)) {
        await this.closeConnect().catch(() => {})
        throw new Error(`Baseline LanceDB store is corrupt: ${(error as Error).message}`, { cause: error })
      }
      throw error
    }
  }

  async initialize(): Promise<boolean> {
    return this.open()
  }

  private async open(recovered = false): Promise<boolean> {
    try {
      if (this._corruptDetected && !recovered) {
        await this.resetCorruptStore("initialize")
        return this.open(true)
      }
      await this.closeConnect()
      const db = await this.getDb()

      const tableNames = await native(this.dbPath, () => db.tableNames())
      const vectorTableExists = tableNames.includes(this.vectorTableName)
      const metadataTableExists = tableNames.includes(this.metadataTableName)

      let needsRecreation = false

      if (!vectorTableExists) {
        await this._createVectorTable(db)
        await this._createMetadataTable(db)
        log.info("LanceDB store initialized", {
          workspacePath: this.workspacePath,
          dbPath: this.dbPath,
          created: true,
          vectorSize: this.vectorSize,
        })
        return true
      }

      this.table = await native(this.dbPath, () => db.openTable(this.vectorTableName))

      const storedVectorSize = metadataTableExists ? await this._getStoredVectorSize(db) : null
      const storedSchema = metadataTableExists ? await this._getMetadataValue(db, KEY.schema) : undefined
      const pointCount = await native(this.dbPath, () => this.table!.countRows())

      if (String(storedSchema) !== SCHEMA || storedVectorSize === null || storedVectorSize !== this.vectorSize) {
        needsRecreation = true
      }

      if (!needsRecreation && pointCount > 0) {
        const storedProfile = metadataTableExists ? await this._getStoredEmbeddingProfile(db) : undefined
        if (!storedProfile || !this._isEmbeddingProfileMatch(storedProfile)) {
          needsRecreation = true
        }
      }

      if (needsRecreation) {
        await this._dropTableIfExists(db, this.vectorTableName)
        await this._dropTableIfExists(db, this.metadataTableName)
        await this._createVectorTable(db)
        await this._createMetadataTable(db)

        log.info("LanceDB store reinitialized for embedding profile change", {
          workspacePath: this.workspacePath,
          dbPath: this.dbPath,
          created: true,
          vectorSize: this.vectorSize,
        })

        return true
      }
      log.info("LanceDB store initialized", {
        workspacePath: this.workspacePath,
        dbPath: this.dbPath,
        created: false,
        vectorSize: this.vectorSize,
      })
      return false
    } catch (error) {
      if (!recovered && corrupt(error)) {
        log.warn("Rebuilding LanceDB store after detecting a zero-byte object", {
          workspacePath: this.workspacePath,
          dbPath: this.dbPath,
        })
        this._corruptDetected = false
        await this.deleteCollection()
        return this.open(true)
      }
      log.error("Failed to initialize LanceDB store", { error })
      throw new Error(`Failed to initialize LanceDB store: ${(error as Error).message}`, { cause: error })
    }
  }

  beginBulkWrite(): void {
    this._bulkDepth += 1
  }

  async endBulkWrite(options?: EndBulkWriteOptions): Promise<void> {
    this._bulkDepth = Math.max(0, this._bulkDepth - 1)
    if (this._bulkDepth > 0) return
    if (options?.compact === false) return
    if (this._writesSinceCompact > 0) {
      this._writesSinceCompact = 0
      this.queueCompact()
    }
    for (;;) {
      await this.pending
      if (!this.compacting && !this.compactQueued) break
    }
  }

  async upsertPoints(
    points: Array<{
      id: string
      vector: number[]
      payload: Record<string, any>
    }>,
    options?: UpsertPointsOptions,
  ): Promise<void> {
    if (points.length === 0) {
      return
    }

    if (this._corruptDetected) {
      await this.resetCorruptStore("upsertPoints")
      throw new Error("LanceDB store was corrupt and has been reset; retry indexing to rebuild.")
    }

    const table = await this.getTable()
    const valids = points.filter((point) => this.isPayloadValid(point.payload))

    if (valids.length === 0) {
      return
    }

    const skipDelete = options?.skipDelete === true

    try {
      // Convert points to LanceDB format
      const lanceData = valids.map((point) => ({
        id: point.id,
        vector: point.vector,
        filePath: point.payload.filePath,
        fileHash: point.payload.fileHash,
        codeChunk: point.payload.codeChunk,
        startLine: point.payload.startLine,
        endLine: point.payload.endLine,
      }))

      // Always validate point IDs before writing.
      const existingIds = lanceData.map((d) => d.id)
      const bad = existingIds.find((id) => !this.isValidId(id))
      if (bad) {
        throw new Error(`Invalid point id format: ${bad}`)
      }

      // Serialize the delete+add commit against other stores' native work so
      // concurrent batches cannot race each other or a compaction.
      await native(this.dbPath, async () => {
        if (!skipDelete && existingIds.length > 0) {
          const escapedIds = existingIds.map((id) => `'${this.escapeSqlString(id)}'`).join(", ")
          const idFilter = `id IN (${escapedIds})`
          await table.delete(idFilter)
        }

        // Insert new data
        await table.add(lanceData)
      })
    } catch (error) {
      if (corrupt(error)) {
        await this.resetCorruptStore("upsertPoints", error)
        throw new Error(`LanceDB store is corrupt and was reset for rebuild: ${(error as Error).message}`, {
          cause: error,
        })
      }
      log.error("Failed to upsert points", { error })
      throw error
    }
    this.noteWrites(skipDelete ? 1 : 2)
  }

  // Temporary till lancedb implements parameter support
  // https://github.com/lance-format/lance/issues/2160
  private escapeSqlString(value: string): string {
    return escapeSqlString(value)
  }

  private isValidId(id: string): boolean {
    // ASSUMPTION: Point IDs are uuidv5 values produced by scanner and file watcher.
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  }

  private escapeSqlLikePattern(pattern: string): string {
    return escapeSqlLikePattern(pattern)
  }

  private isPayloadValid(payload: Record<string, unknown> | null | undefined): payload is Payload {
    if (!payload) {
      return false
    }
    const validKeys = ["filePath", "fileHash", "codeChunk", "startLine", "endLine"]
    const hasValidKeys = validKeys.every((key) => key in payload)
    return hasValidKeys
  }

  async search(
    queryVector: number[],
    directoryPrefix?: string,
    minScore?: number,
    maxResults?: number,
  ): Promise<VectorStoreSearchResult[]> {
    try {
      if (this._corruptDetected) {
        await this.resetCorruptStore("search")
        throw new Error("LanceDB store was corrupt and has been reset; retry indexing to rebuild.")
      }
      const table = await this.getTable()
      const actualMinScore = minScore ?? DEFAULT_SEARCH_MIN_SCORE
      const actualMaxResults = maxResults ?? DEFAULT_MAX_SEARCH_RESULTS

      // High lane: interactive search overtakes pending normal writes and low compactions (never preempts running commits).
      return await native(
        this.dbPath,
        () => runLanceVectorQuery(table, queryVector, directoryPrefix, actualMinScore, actualMaxResults),
        "high",
      )
    } catch (error) {
      if (corrupt(error)) {
        await this.resetCorruptStore("search", error)
        throw new Error(`LanceDB store is corrupt and was reset for rebuild: ${(error as Error).message}`, {
          cause: error,
        })
      }
      log.error("Failed to search points", { error })
      throw error
    }
  }

  async deletePointsByFilePath(filePath: string): Promise<void> {
    return this.deletePointsByMultipleFilePaths([filePath])
  }

  async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) {
      return
    }

    if (this._corruptDetected) {
      await this.resetCorruptStore("deletePointsByMultipleFilePaths")
      throw new Error("LanceDB store was corrupt and has been reset; retry indexing to rebuild.")
    }

    try {
      const table = await this.getTable()
      const workspaceRoot = this.workspacePath
      const normalizedPaths = filePaths.map((fp) =>
        path.normalize(path.isAbsolute(fp) ? path.relative(workspaceRoot, fp) : fp),
      )

      // Create filter condition for multiple file paths
      const escapedPaths = normalizedPaths.map((fp) => `'${this.escapeSqlString(fp)}'`).join(", ")
      const filterCondition = `\`filePath\` IN (${escapedPaths})`
      await native(this.dbPath, () => table.delete(filterCondition))
    } catch (error) {
      if (corrupt(error)) {
        await this.resetCorruptStore("deletePointsByMultipleFilePaths", error)
        throw new Error(`LanceDB store is corrupt and was reset for rebuild: ${(error as Error).message}`, {
          cause: error,
        })
      }
      log.error("Failed to delete points by file paths", { error })
      throw error
    }
    this.noteWrites(1)
  }

  async getIndexedFilePaths(): Promise<Set<string>> {
    try {
      if (this._corruptDetected) {
        await this.resetCorruptStore("getIndexedFilePaths")
        await this.open(true)
        return new Set()
      }
      const table = await this.getTable()
      const rows = await native(this.dbPath, () => table.query().select(["filePath"]).toArray())
      const paths = new Set<string>()
      for (const row of rows as Array<{ filePath?: unknown }>) {
        if (typeof row.filePath === "string" && row.filePath.length > 0) {
          paths.add(path.normalize(row.filePath))
        }
      }
      return paths
    } catch (error) {
      if (corrupt(error)) {
        await this.resetCorruptStore("getIndexedFilePaths", error)
        await this.open(true)
        return new Set()
      }
      log.error("Failed to list indexed file paths", { error })
      throw error
    }
  }

  async deleteCollection(): Promise<void> {
    await this.closeConnect()
    try {
      if (fs.existsSync(this.dbPath)) {
        fs.rmSync(this.dbPath, { recursive: true, force: true })
      }
    } catch (error) {
      // If file deletion fails, try to clear the collection and metadata table
      try {
        const db = await this.getDb()
        await this._dropTableIfExists(db, this.vectorTableName)
        await this._dropTableIfExists(db, this.metadataTableName)
      } catch (clearError) {
        log.error("Failed to clear collection and metadata", { error: clearError })
      }
      throw error
    }
  }

  async clearCollection(): Promise<void> {
    try {
      const table = await this.getTable()
      const db = await this.getDb()
      await native(this.dbPath, async () => {
        // Delete all records from the table
        await table.delete("true") // Delete all records

        // Also clear metadata table
        try {
          const tableNames = await db.tableNames()

          if (tableNames.includes(this.metadataTableName)) {
            const metadataTable = await db.openTable(this.metadataTableName)
            await metadataTable.delete("true")
          }
        } catch (metadataError) {
          log.warn("Failed to clear metadata table", { error: metadataError })
        }
      })

      // Run optimization to clean up disk space after clearing
      await this.optimizeTable()
    } catch (error) {
      if (corrupt(error)) {
        await this.resetCorruptStore("clearCollection", error)
        await this.open(true)
        return
      }
      log.error("Failed to clear collection", { error })
      throw error
    }
  }

  async collectionExists(): Promise<boolean> {
    try {
      const db = await this.getDb()
      const tableNames = await native(this.dbPath, () => db.tableNames())
      return tableNames.includes(this.vectorTableName)
    } catch (error) {
      return false
    }
  }

  async close(): Promise<void> {
    await this.closeConnect()
  }

  private async closeConnect(): Promise<void> {
    // Drain compaction work, including a compaction the previous finish queued
    // in its `finally`: the snapshot above only awaits the compaction running
    // at call time, so loop until no compaction is outstanding.
    for (;;) {
      await this.pending
      if (!this.compacting && !this.compactQueued) break
    }
    if (this.table) {
      this.table = null
    }
    const db = this.db
    if (db) {
      this.db = null
      await native(this.dbPath, () => Promise.resolve(db.close()))
    }
  }

  /**
   * Counts modification operations and schedules compaction once enough have
   * accumulated, so a long scan does not produce unbounded fragments and version
   * manifests. Compaction runs in the background and never overlaps itself, so it
   * cannot block the write that triggered it.
   */
  private noteWrites(ops: number): void {
    this._writesSinceCompact += ops
    const threshold = this._bulkDepth > 0 ? LANCEDB_BULK_COMPACT_EVERY_WRITES : LANCEDB_COMPACT_EVERY_WRITES
    if (this._writesSinceCompact < threshold) return
    this._writesSinceCompact = 0
    this.queueCompact()
  }

  private queueCompact(): void {
    if (this.compacting) {
      this.compactQueued = true
      return
    }
    this.compacting = true
    this.pending = this.optimizeTable().finally(() => {
      this.compacting = false
      if (this.compactQueued) {
        this.compactQueued = false
        this.queueCompact()
      }
    })
  }

  /**
   * Optimizes the table to reduce disk space usage and improve performance.
   * This method performs compaction, pruning of old versions, and index optimization.
   * Should be called periodically to prevent unbounded disk space growth.
   */
  async optimizeTable(): Promise<void> {
    try {
      const table = await this.getTable()

      await native(
        this.dbPath,
        () =>
          table.optimize({
            // Keep recent versions so concurrent readers/writers never reference a
            // manifest that was just pruned. A zero-length window (new Date()) makes
            // every subsequent commit run an auto-cleanup that races other processes.
            cleanupOlderThan: new Date(Date.now() - LANCEDB_CLEANUP_RETENTION_MS),
            deleteUnverified: false,
          }),
        "low",
      )
    } catch (error) {
      if (corrupt(error)) {
        this._corruptDetected = true
        log.warn("Detected zero-byte corruption during LanceDB optimization; store will rebuild on next operation", {
          workspacePath: this.workspacePath,
          dbPath: this.dbPath,
          error: (error as Error).message,
        })
        return
      }
      log.error("Failed to optimize table", { error })
    }
  }

  /**
   * Returns whether the collection is empty/incompatible, partially populated
   * from an interrupted scan with matching profile, or complete.
   */
  async getIndexingState(): Promise<IndexingStoreState> {
    try {
      if (this._corruptDetected) {
        await this.resetCorruptStore("getIndexingState")
        await this.open(true)
        return "empty"
      }
      const db = await this.getDb()
      const table = await this.getTable()
      const pointCount = await native(this.dbPath, () => table.countRows())
      if (pointCount === 0) {
        log.info("LanceDB has no indexed data", {
          workspacePath: this.workspacePath,
          reason: "points_zero",
        })
        return "empty"
      }
      const rows = await native(this.dbPath, async () => {
        const metadataTable = await db.openTable(this.metadataTableName)
        return metadataTable.query().where(`key = '${KEY.complete}'`).toArray()
      })
      const complete = rows.length > 0 ? String(rows[0].value) === "true" : false
      if (complete) {
        log.info("LanceDB indexing metadata evaluated", {
          workspacePath: this.workspacePath,
          pointCount,
          state: "complete",
        })
        return "complete"
      }

      const storedSchema = await this._getMetadataValue(db, KEY.schema)
      const storedProfile = await this._getStoredEmbeddingProfile(db)
      const compatible =
        String(storedSchema) === SCHEMA && storedProfile !== undefined && this._isEmbeddingProfileMatch(storedProfile)
      const state: IndexingStoreState = compatible ? "partial" : "empty"
      log.info("LanceDB indexing metadata evaluated", {
        workspacePath: this.workspacePath,
        pointCount,
        state,
      })
      return state
    } catch (error) {
      if (corrupt(error)) {
        await this.resetCorruptStore("getIndexingState", error)
        await this.open(true)
        return "empty"
      }
      log.error("Failed to check if collection has data", { error })
      throw error
    }
  }

  /**
   * Checks if the collection exists and has indexed points
   * @returns Promise resolving to boolean indicating if the collection exists and has points
   */
  async hasIndexedData(): Promise<boolean> {
    return (await this.getIndexingState()) === "complete"
  }

  private async _writeMetadataBatch(entries: Array<{ key: string; value: unknown }>): Promise<void> {
    for (const entry of entries) {
      if (!this.isValidMetadataKey(entry.key)) {
        throw new Error(`Invalid metadata key: ${entry.key}`)
      }
    }
    const db = await this.getDb()
    const keyList = entries.map((entry) => `'${entry.key}'`).join(", ")
    // All values must be strings to prevent LanceDB from inferring the value column
    // type as number from the first row, which corrupts subsequent string/boolean values.
    const rows = entries.map((entry) => ({ key: entry.key, value: String(entry.value) }))
    await native(this.dbPath, async () => {
      const metadataTable = await db.openTable(this.metadataTableName)
      await metadataTable.delete(`key IN (${keyList})`)
      await metadataTable.add(rows)
    })
  }

  private _profileMetadataEntries(complete: "true" | "false"): Array<{ key: string; value: unknown }> {
    return [
      { key: KEY.schema, value: SCHEMA },
      { key: KEY.provider, value: this.profile.provider },
      { key: KEY.model, value: this.profile.modelId },
      { key: KEY.dimension, value: this.profile.dimension },
      { key: KEY.size, value: this.vectorSize },
      { key: KEY.workspace, value: this.workspacePath },
      { key: KEY.complete, value: complete },
    ]
  }

  private _lifecycleMetadataEntries(
    complete: "true" | "false",
    incompleteFiles = "0",
    lastScanError = "",
  ): Array<{ key: string; value: unknown }> {
    return [
      ...this._profileMetadataEntries(complete),
      { key: KEY.incompleteFiles, value: incompleteFiles },
      { key: KEY.lastScanError, value: lastScanError },
    ]
  }

  /**
   * Marks the indexing process as complete by storing metadata
   * Should be called after a successful full workspace scan or incremental scan
   */
  async markIndexingComplete(): Promise<void> {
    try {
      await this._writeMetadataBatch(this._lifecycleMetadataEntries("true", "0", ""))
      log.info("Marked indexing as complete")
    } catch (error) {
      log.error("Failed to mark indexing as complete", { error })
      throw error
    }
  }

  /**
   * Marks the indexing process as incomplete by storing metadata
   * Should be called at the start of indexing to indicate work in progress
   */
  async markIndexingIncomplete(): Promise<void> {
    try {
      await this._writeMetadataBatch(this._lifecycleMetadataEntries("false", "0", ""))
      log.info("Marked indexing as incomplete (in progress)")
    } catch (error) {
      log.error("Failed to mark indexing as incomplete", { error })
      throw error
    }
  }

  /**
   * Records that the index is queryable but some files failed to embed, preserving profile metadata
   * and leaving failed file hashes uncached so the next scan retries them.
   */
  async markIndexingPartial(opts: { failedFiles: number; message?: string }): Promise<void> {
    try {
      const count = Number.isFinite(opts.failedFiles) ? Math.max(1, Math.floor(opts.failedFiles)) : 1
      const lastError = sanitizeShortError(opts.message)
      await this._writeMetadataBatch(this._lifecycleMetadataEntries("false", String(count), lastError))
      log.info("Marked indexing as partial (some embedding batches failed)", { failedFiles: count })
    } catch (error) {
      log.error("Failed to mark indexing as partial", { error })
      throw error
    }
  }

  /**
   * Prunes stale/deleted/ignored file vectors and/or compacts table fragments on a live open store.
   * Never calls open()/initialize()/markIndexing*()/close() and never modifies `indexing_complete`.
   */
  async maintainTables(opts: MaintainTablesOptions): Promise<MaintainTablesResult> {
    const db = await this.getDb()
    const vectorTable = await this.getTable()
    const metadataTable = await withNativeLock(this.dbPath, "normal", async () => {
      const names = await db.tableNames()
      return names.includes(this.metadataTableName) ? db.openTable(this.metadataTableName) : undefined
    }).catch((err) => {
      log.warn("failed to open metadata table handle for maintenance", { dbPath: this.dbPath, err })
      return undefined
    })

    const beforeBytes = (await getDirectorySize(this.dbPath)).bytes
    let removedFiles = 0
    let removedChunks = 0
    const cancelled = () => opts.isCancelled?.() === true

    // Advance cached table handles once up front and pin a dedicated stream snapshot so
    // concurrent live writes/checkoutLatest on this.table never move the prune cursor.
    let streamTable: Table | undefined
    await withNativeLock(this.dbPath, "normal", async () => {
      if (typeof vectorTable.checkoutLatest === "function") await vectorTable.checkoutLatest()
      if (metadataTable && typeof metadataTable.checkoutLatest === "function") await metadataTable.checkoutLatest()
      if (opts.prune) {
        try {
          streamTable = await db.openTable(this.vectorTableName)
          if (typeof streamTable.checkoutLatest === "function") await streamTable.checkoutLatest()
        } catch (err) {
          log.warn("failed to open dedicated stream handle for prune; using live table snapshot", {
            dbPath: this.dbPath,
            err,
          })
          streamTable = vectorTable
        }
      }
    })

    if (opts.prune) {
      const fileSet = new Set<string>()
      const sourceTable = streamTable ?? vectorTable
      // Stream pinned MVCC snapshot OUTSIDE native lock so high-lane search is never blocked.
      for await (const batch of sourceTable.query().select(["filePath"])) {
        const rows = batch.toArray() as Array<{ filePath?: unknown }>
        for (const row of rows) {
          if (typeof row.filePath === "string" && row.filePath.length > 0) {
            fileSet.add(row.filePath)
          }
        }
      }

      // FS stat + ignore checks run OUTSIDE any native lock.
      const stalePaths = await findStaleVectorPaths(fileSet, {
        unitDir: opts.unitDir,
        ancestorRoot: opts.ancestorRoot,
      })

      const totalBefore = await withNativeLock(this.dbPath, "normal", () => vectorTable.countRows())
      const chunkSize = 200
      let pendingFlush = false
      try {
        for (let i = 0; i < stalePaths.length; i += chunkSize) {
          if (cancelled()) break
          const chunk = stalePaths.slice(i, i + chunkSize)
          const escaped = chunk.map((fp) => `'${escapeSqlString(fp)}'`).join(", ")
          // Rows deleted FIRST inside lock; only after delete succeeds drop cache keys and persist them.
          // If delete fails, cache keys for this chunk are untouched -> rows and cache stay consistent.
          await withNativeLock(this.dbPath, "normal", () => vectorTable.delete(`\`filePath\` IN (${escaped})`))
          removedFiles += chunk.length
          if (opts.syncCacheKey) {
            for (const rel of chunk) {
              opts.syncCacheKey(path.resolve(opts.unitDir, rel))
            }
            pendingFlush = true
          }
          if (opts.flushCache) {
            try {
              await opts.flushCache()
              pendingFlush = false
            } catch (err) {
              log.warn("failed to flush hash cache after pruning chunk; will retry", { dbPath: this.dbPath, err })
            }
          }
        }
      } finally {
        if (pendingFlush && opts.flushCache) {
          await opts.flushCache().catch((err) => log.warn("failed to flush hash cache in maintenance finally", { err }))
          pendingFlush = false
        }
      }
      const totalAfter = await withNativeLock(this.dbPath, "normal", () => vectorTable.countRows())
      removedChunks = Math.max(0, totalBefore - totalAfter)
    }

    if (opts.compact && !cancelled()) {
      const cutoff = new Date(Date.now() - Math.max(0, opts.retentionMs ?? LANCEDB_CLEANUP_RETENTION_MS))
      await withNativeLock(this.dbPath, "low", () =>
        vectorTable.optimize({
          cleanupOlderThan: cutoff,
          deleteUnverified: false,
        }),
      )
      if (metadataTable && !cancelled()) {
        await withNativeLock(this.dbPath, "low", () =>
          metadataTable.optimize({
            cleanupOlderThan: cutoff,
            deleteUnverified: false,
          }),
        )
      }
    }

    const afterBytes = (await getDirectorySize(this.dbPath)).bytes
    return {
      removedFiles,
      removedChunks,
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      ...(cancelled() ? { skipped: "cancelled" as const } : {}),
    }
  }
}
