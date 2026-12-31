export { CodeIndexManager } from "./manager"
export { CodeIndexConfigManager, type IndexingConfigInput } from "./config-manager"
export { CodeIndexStateManager, type IndexingState } from "./state-manager"
export { CodeIndexSearchService, isAllowedSearchFile } from "./search-service"
export { CodeIndexOrchestrator } from "./orchestrator"
export { CodeIndexServiceFactory } from "./service-factory"
export { CacheManager, computeCacheFilename } from "./cache-manager"
export {
  LanceDBVectorStore,
  canonicalDbPath,
  computeLanceDBName,
  withNativeLock,
  searchLanceDbStoreReadOnly,
  type LanceNativeLane,
  type ReadOnlySearchOptions,
} from "./vector-store/lancedb-vector-store"
export {
  collectionsManifestPath,
  compactVectorDatabase,
  deleteVectorDatabaseFiles,
  discoverVectorDatabases,
  extractSubfolderDatabase,
  getDirectorySize,
  invalidateVectorDatabaseCache,
  measureDirectorySizeBytes,
  maintainOfflineVectorDatabase,
  mergeVectorDatabases,
  pruneVectorDatabase,
  readCollections,
  readMaintenanceHistory,
  recordMaintenanceHistory,
  maintenanceHistoryPath,
  removeCollection,
  resolveVirtualUnitMembers,
  tryAutoSliceSubfolderDatabase,
  upsertCollection,
  writeCollections,
  AutoSliceTargetInUseError,
  type AutoSliceSubfolderResult,
  type CompactDatabaseResult,
  type ExtractSubfolderResult,
  type MaintenanceHistoryEntry,
  type MaintenanceHistoryFile,
  type MaintenanceHistoryPatch,
  type MergeDatabaseResult,
  type MergeSourceDescriptor,
  type PruneDatabaseResult,
  type VectorDatabaseCollection,
  type VectorDatabaseInfo,
  type VectorDatabaseKind,
} from "./vector-store/database-manager"
export { findStaleCacheKeys, findStaleVectorPaths } from "./vector-store/stale-paths"
export { sanitizeShortError } from "./shared/validation-helpers"
export { resolveEmbeddingProfile, getEmbeddingProfileKey, type EmbeddingProfile } from "./embedding-profile"
export { isTransientFsError, withFsRetry } from "./shared/fs-retry"
export { Emitter, type Disposable } from "./runtime"

export type { ICodeIndexManager, IndexProgressUpdate, EmbedderProvider } from "./interfaces/manager"

export type {
  IndexingTelemetryEvent,
  IndexingTelemetryMode,
  IndexingTelemetryReporter,
  IndexingTelemetrySource,
  IndexingTelemetryTrigger,
} from "./interfaces/telemetry"

export type { CodeIndexConfig, PreviousConfigSnapshot, EmbeddingTransport, ManagedEmbedding } from "./interfaces/config"
export type { OpenRouterProviderSort } from "./embedders/openrouter"
export { KILO_INDEXING_FEATURE } from "./embedders/kilo"

export type { IEmbedder, EmbeddingResponse, EmbedderInfo, AvailableEmbedders } from "./interfaces/embedder"

export type {
  IVectorStore,
  VectorStoreSearchResult,
  PointStruct,
  Payload,
  MaintainTablesOptions,
  MaintainTablesResult,
} from "./interfaces/vector-store"

export type {
  ICodeParser,
  IDirectoryScanner,
  IFileWatcher,
  CodeBlock,
  DirectoryScanResult,
  FileProcessingResult,
  BatchProcessingSummary,
} from "./interfaces/file-processor"

export type { ICacheManager } from "./interfaces/cache"
