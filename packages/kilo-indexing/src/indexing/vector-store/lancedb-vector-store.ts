import { createHash } from "crypto"
import * as path from "path"
import type { Connection, Table, VectorQuery } from "@lancedb/lancedb"
import type {
  EndBulkWriteOptions,
  IndexingStoreState,
  IVectorStore,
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
import { loadLanceDB } from "./lancedb-loader"

const log = Log.create({ service: "lancedb-store" })

// Serializes native LanceDB work per database directory. Queues are keyed by
// dbPath so concurrent workspaces index in parallel, while operations on the
// same database (upserts, deletes, compactions, connects) stay serialized.
const nativeQueues = new Map<string, Promise<void>>()

function native<T>(key: string, run: () => Promise<T>): Promise<T> {
  const task = (nativeQueues.get(key) ?? Promise.resolve()).then(run)
  const tail = task.then(
    () => undefined,
    () => undefined,
  )
  nativeQueues.set(key, tail)
  // Drop the entry once it settles so workspaces touched long ago do not leak.
  void tail.finally(() => {
    if (nativeQueues.get(key) === tail) nativeQueues.delete(key)
  })
  return task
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
    // Set up database path
    this.dbPath = path.join(dbDirectory, dbName)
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
    return value.replace(/'/g, "''")
  }

  private isValidId(id: string): boolean {
    // ASSUMPTION: Point IDs are uuidv5 values produced by scanner and file watcher.
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  }

  private escapeSqlLikePattern(pattern: string): string {
    let escaped = this.escapeSqlString(pattern)
    escaped = escaped.replace(/\\/g, "\\\\")
    escaped = escaped.replace(/%/g, "\\%").replace(/_/g, "\\_")

    return escaped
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

      // Build filter condition with directory boundary matching so `proj` does not match `proj-2/foo.ts`.
      let filter = ""
      if (directoryPrefix) {
        const trimmed = directoryPrefix.replace(/^(?:\.[\\/])+/, "").replace(/[\\/]+$/, "")
        if (trimmed && trimmed !== ".") {
          const escapedExact = this.escapeSqlString(trimmed)
          const escapedLike = this.escapeSqlLikePattern(trimmed)
          filter = `(\`filePath\` = '${escapedExact}' OR \`filePath\` LIKE '${escapedLike}/%' OR \`filePath\` LIKE '${escapedLike}\\\\%')`
        }
      }

      const list = await native(this.dbPath, async () => {
        // Perform vector search with distance range filtering
        let searchQuery = (await table.search(queryVector)) as VectorQuery
        if (filter !== "") {
          searchQuery = searchQuery.where(filter)
        }
        searchQuery = searchQuery
          .distanceType("cosine")
          .distanceRange(0, 1 - actualMinScore)
          .limit(actualMaxResults)

        return searchQuery.toArray()
      })
      const results = list.map((result: any) => ({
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

      return results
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

      await native(this.dbPath, () =>
        table.optimize({
          // Keep recent versions so concurrent readers/writers never reference a
          // manifest that was just pruned. A zero-length window (new Date()) makes
          // every subsequent commit run an auto-cleanup that races other processes.
          cleanupOlderThan: new Date(Date.now() - LANCEDB_CLEANUP_RETENTION_MS),
          deleteUnverified: false,
        }),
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

  /**
   * Marks the indexing process as complete by storing metadata
   * Should be called after a successful full workspace scan or incremental scan
   */
  async markIndexingComplete(): Promise<void> {
    try {
      await this._writeMetadataBatch(this._profileMetadataEntries("true"))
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
      await this._writeMetadataBatch(this._profileMetadataEntries("false"))
      log.info("Marked indexing as incomplete (in progress)")
    } catch (error) {
      log.error("Failed to mark indexing as incomplete", { error })
      throw error
    }
  }
}
