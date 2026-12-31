/**
 * Interface for vector database clients
 */
export type PointStruct = {
  id: string
  vector: number[]
  payload: Record<string, any>
}

export type IndexingStoreState = "empty" | "partial" | "complete"

export type UpsertPointsOptions = {
  /** Skip per-batch delete-by-id when callers already removed stale points or are writing to a fresh collection. */
  skipDelete?: boolean
}

export type EndBulkWriteOptions = {
  /** Whether to run a final compaction/optimization pass (default true; pass false on cancel/shutdown). */
  compact?: boolean
}

export type MaintainTablesOptions = {
  prune: boolean
  compact: boolean
  unitDir: string
  ancestorRoot?: string
  retentionMs?: number
  isCancelled?: () => boolean
  syncCacheKey?: (absPath: string) => void
  flushCache?: () => Promise<void>
}

export type MaintainTablesResult = {
  removedFiles: number
  removedChunks: number
  beforeBytes: number
  afterBytes: number
  reclaimedBytes: number
  /** Present when maintenance stopped early or skipped (cancelled, concurrent scan, or store not indexed). */
  skipped?: "scan_in_progress" | "not_indexed" | "cancelled"
}

export interface IVectorStore {
  /** Absolute on-disk path for file-backed stores (e.g. LanceDB); undefined for remote stores like Qdrant. */
  readonly databasePath?: string
  /**
   * Opens an existing complete store without mutating it.
   */
  openExisting?(): Promise<void>
  close?(): Promise<void>

  /**
   * Initializes the vector store
   * @returns Promise resolving to boolean indicating if a new collection was created
   */
  initialize(): Promise<boolean>

  /**
   * Upserts points into the vector store
   * @param points Array of points to upsert
   * @param options Optional write behavior hints
   */
  upsertPoints(points: PointStruct[], options?: UpsertPointsOptions): Promise<void>

  /**
   * Signals the start of a bulk scan so the store can defer frequent compactions
   * until the scan finishes.
   */
  beginBulkWrite?(): void

  /**
   * Signals the end of a bulk scan and optionally runs a single compaction pass.
   */
  endBulkWrite?(options?: EndBulkWriteOptions): Promise<void>

  /**
   * Returns whether the store is empty/incompatible, partially populated from an
   * interrupted scan with matching profile, or complete.
   */
  getIndexingState?(): Promise<IndexingStoreState>

  /**
   * Optional helper returning workspace-relative file paths currently present in the store.
   * Used during resumed scans to batch-delete only genuine partial-file orphans instead of
   * issuing a delete per uncached file.
   */
  getIndexedFilePaths?(): Promise<Set<string>>

  /**
   * Searches for similar vectors
   * @param queryVector Vector to search for
   * @param directoryPrefix Optional directory prefix to filter results
   * @param minScore Optional minimum score threshold
   * @param maxResults Optional maximum number of results to return
   * @returns Promise resolving to search results
   */
  search(
    queryVector: number[],
    directoryPrefix?: string,
    minScore?: number,
    maxResults?: number,
  ): Promise<VectorStoreSearchResult[]>

  /**
   * Deletes points by file path
   * @param filePath Path of the file to delete points for
   */
  deletePointsByFilePath(filePath: string): Promise<void>

  /**
   * Deletes points by multiple file paths
   * @param filePaths Array of file paths to delete points for
   */
  deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void>

  /**
   * Clears all points from the collection
   */
  clearCollection(): Promise<void>

  /**
   * Deletes the entire collection.
   */
  deleteCollection(): Promise<void>

  /**
   * Checks if the collection exists
   * @returns Promise resolving to boolean indicating if the collection exists
   */
  collectionExists(): Promise<boolean>

  /**
   * Checks if the collection exists and has indexed points
   * @returns Promise resolving to boolean indicating if the collection exists and has points
   */
  hasIndexedData(): Promise<boolean>

  /**
   * Marks the indexing process as complete by storing metadata
   * Should be called after a successful full workspace scan or incremental scan
   */
  markIndexingComplete(): Promise<void>

  /**
   * Marks the indexing process as incomplete by storing metadata
   * Should be called at the start of indexing to indicate work in progress
   */
  markIndexingIncomplete(): Promise<void>

  /**
   * Marks the index as queryable-but-partial after some files failed to embed.
   */
  markIndexingPartial?(opts: { failedFiles: number; message?: string }): Promise<void>

  /**
   * Prunes stale file vectors and/or compacts table fragments on an open store without
   * touching `indexing_complete`, closing the store, or re-initializing tables.
   */
  maintainTables?(opts: MaintainTablesOptions): Promise<MaintainTablesResult>
}

export interface VectorStoreSearchResult {
  id: string | number
  score: number
  payload?: Payload | null
}

export interface Payload {
  filePath: string
  fileHash?: string
  codeChunk: string
  startLine: number
  endLine: number
  [key: string]: any
}
