import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { IndexingStatusInfo, IndexingWarningInfo } from "@/kilocode/indexing-event"
import { Authorization } from "@/server/routes/instance/httpapi/middleware/authorization"
import { InstanceContextMiddleware } from "@/server/routes/instance/httpapi/middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
} from "@/server/routes/instance/httpapi/middleware/workspace-routing"
import { described } from "@/server/routes/instance/httpapi/groups/metadata"
import { AccountUnavailable } from "@/kilocode/account/wire"

export { IndexingStatusInfo, IndexingStatusState, IndexingWarningInfo } from "@/kilocode/indexing-event"

export const KiloEmbeddingModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  dimension: Schema.Int.check(Schema.isGreaterThan(0)),
  scoreThreshold: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  note: Schema.optional(Schema.String),
})

export const KiloEmbeddingModelCatalog = Schema.Struct({
  defaultModel: Schema.String,
  models: Schema.Array(KiloEmbeddingModel),
  aliases: Schema.Record(Schema.String, Schema.String),
}).annotate({ identifier: "KiloEmbeddingModelCatalog" })

const root = "/indexing"
const IndexingConsent = Schema.Struct({
  enabled: Schema.Boolean,
})

export const IndexingSessionQuery = Schema.Struct({
  ...WorkspaceRoutingQuery.fields,
  sessionID: Schema.optional(Schema.String),
  override: Schema.optional(Schema.String),
})

const EmbedderProviderSchema = Schema.Literals([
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
])

export const FleetProfileSchema = Schema.Struct({
  provider: EmbedderProviderSchema,
  modelId: Schema.String,
  dimension: Schema.Finite,
})

export const FleetJobSchema = Schema.Struct({
  id: Schema.String,
  workspaceRoot: Schema.String,
  profile: FleetProfileSchema,
  action: Schema.Literals(["index", "rescan", "compact", "prune", "clean"]),
  trigger: Schema.Literals(["manual", "auto"]),
  state: Schema.Literals(["running", "completed", "completed_with_errors", "cancelled"]),
  startedAt: Schema.Finite,
  updatedAt: Schema.Finite,
  completedAt: Schema.optional(Schema.Finite),
  totalFolders: Schema.Finite,
  completedFolders: Schema.Finite,
  queuedPriority: Schema.Finite,
  queuedBackground: Schema.Finite,
  activeFolderCount: Schema.Finite,
  currentFolder: Schema.optional(Schema.String),
  active: Schema.Array(
    Schema.Struct({
      relPath: Schema.String,
      phase: Schema.Literals(["starting", "scan", "prune", "compact"]),
      processedFiles: Schema.optional(Schema.Finite),
      totalFiles: Schema.optional(Schema.Finite),
    }),
  ),
  priorityPaths: Schema.Array(Schema.String),
  reclaimedBytes: Schema.Finite,
  removedFiles: Schema.Finite,
  removedChunks: Schema.Finite,
  failed: Schema.Finite,
  errors: Schema.Array(
    Schema.Struct({
      relPath: Schema.String,
      message: Schema.String,
    }),
  ),
  deduped: Schema.optional(Schema.Boolean),
  rootFallbackState: Schema.optional(Schema.Literals(["queued", "running", "completed", "cancelled", "error"])),
  includeRootFallback: Schema.Boolean,
}).annotate({ identifier: "KiloIndexingFleetJob" })

export const MaintenanceItemSchema = Schema.Struct({
  dbPath: Schema.String,
  kind: Schema.Literals(["compact", "prune", "clean"]),
  state: Schema.Literals(["queued", "running"]),
  unitDir: Schema.String,
  deferrals: Schema.optional(Schema.Finite),
}).annotate({ identifier: "KiloIndexingMaintenanceItem" })

export const MaintenanceQueueSchema = Schema.Struct({
  queued: Schema.Finite,
  running: Schema.Finite,
  current: Schema.optional(Schema.String),
  items: Schema.Array(MaintenanceItemSchema),
}).annotate({ identifier: "KiloIndexingMaintenanceQueue" })

export const VectorDatabaseEntrySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["unit", "virtual", "physical"]),
  workspacePath: Schema.String,
  includePaths: Schema.Array(Schema.String),
  isWholeWorkspace: Schema.Boolean,
  dbName: Schema.optional(Schema.String),
  dbPath: Schema.optional(Schema.String),
  cachePath: Schema.optional(Schema.String),
  provider: EmbedderProviderSchema,
  modelId: Schema.String,
  dimension: Schema.Finite,
  complete: Schema.Boolean,
  chunkCount: Schema.Finite,
  fileCount: Schema.Finite,
  diskBytes: Schema.Finite,
  updatedAt: Schema.Finite,
  watcherMode: Schema.optional(Schema.Literals(["live", "manual"])),
  sourceIds: Schema.optional(Schema.Array(Schema.String)),
  inWorkspace: Schema.Boolean,
  incompleteFiles: Schema.optional(Schema.Finite),
  lastScanError: Schema.optional(Schema.String),
  hashCacheCount: Schema.optional(Schema.Finite),
  reclaimableBytes: Schema.optional(Schema.Finite),
  lastCompactedAt: Schema.optional(Schema.Finite),
  lastReclaimedBytes: Schema.optional(Schema.Finite),
  constituentIds: Schema.optional(Schema.Array(Schema.String)),
  running: Schema.Boolean,
  workerLoaded: Schema.optional(Schema.Boolean),
  partialReason: Schema.optional(Schema.String),
  status: IndexingStatusInfo,
}).annotate({ identifier: "VectorDatabaseEntry" })

export const VectorDatabaseListResponse = Schema.Struct({
  workspacePath: Schema.String,
  lancedbDirectory: Schema.String,
  totalDiskBytes: Schema.Finite,
  workspaceDiskBytes: Schema.optional(Schema.Finite),
  snapshotDiskBytes: Schema.optional(Schema.Finite),
  externalDiskBytes: Schema.optional(Schema.Finite),
  reclaimableBytes: Schema.optional(Schema.Finite),
  databases: Schema.Array(VectorDatabaseEntrySchema),
  fleet: Schema.optional(Schema.Array(FleetJobSchema)),
  activeMaintenanceCount: Schema.optional(Schema.Finite),
  maintenance: Schema.optional(MaintenanceQueueSchema),
}).annotate({ identifier: "VectorDatabaseListResponse" })

export const VectorDatabaseCreatePayload = Schema.Struct({
  name: Schema.optional(Schema.String),
  includePaths: Schema.mutable(Schema.Array(Schema.String)),
  provider: Schema.optional(EmbedderProviderSchema),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  dimension: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  watcherMode: Schema.optional(Schema.Literals(["live", "manual"])),
  startNow: Schema.optional(Schema.Boolean),
})

export const VectorDatabaseActionPayload = Schema.Struct({
  id: Schema.String,
  action: Schema.Literals(["start", "pause", "rescan", "compact", "prune", "clear", "delete"]),
})

export const VectorDatabaseMergePayload = Schema.Struct({
  name: Schema.String,
  sourceIds: Schema.mutable(Schema.Array(Schema.String)),
  mode: Schema.Literals(["virtual", "physical"]),
})

export const FleetVectorDatabasesPayload = Schema.Struct({
  action: Schema.Literals(["index", "rescan", "compact", "prune", "clean", "cancel", "pause"]),
  includePaths: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  priorityPaths: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  provider: Schema.optional(EmbedderProviderSchema),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  dimension: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  includeRootFallback: Schema.optional(Schema.Boolean),
  jobId: Schema.optional(Schema.String),
})

export const VectorDatabaseMutationResponse = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
  databases: Schema.Array(VectorDatabaseEntrySchema),
  workspacePath: Schema.optional(Schema.String),
  lancedbDirectory: Schema.optional(Schema.String),
  totalDiskBytes: Schema.optional(Schema.Finite),
  workspaceDiskBytes: Schema.optional(Schema.Finite),
  snapshotDiskBytes: Schema.optional(Schema.Finite),
  externalDiskBytes: Schema.optional(Schema.Finite),
  reclaimableBytes: Schema.optional(Schema.Finite),
  fleet: Schema.optional(Schema.Array(FleetJobSchema)),
  activeMaintenanceCount: Schema.optional(Schema.Finite),
  maintenance: Schema.optional(MaintenanceQueueSchema),
  job: Schema.optional(FleetJobSchema),
}).annotate({ identifier: "VectorDatabaseMutationResponse" })

export const IndexingPaths = {
  status: `${root}/status`,
  consent: `${root}/consent`,
  models: `${root}/models`,
  warnings: `${root}/warnings`,
  rescan: `${root}/rescan`,
  databases: `${root}/databases`,
  databaseAction: `${root}/databases/action`,
  databaseMerge: `${root}/databases/merge`,
  databaseFleet: `${root}/databases/fleet`,
} as const

export const IndexingApi = HttpApi.make("indexing")
  .add(
    HttpApiGroup.make("indexing")
      .add(
        HttpApiEndpoint.get("status", IndexingPaths.status, {
          query: IndexingSessionQuery,
          success: described(IndexingStatusInfo, "Indexing status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.status",
            summary: "Get indexing status",
            description: "Retrieve the current code indexing status for the active project or session.",
          }),
        ),
        HttpApiEndpoint.get("warnings", IndexingPaths.warnings, {
          query: IndexingSessionQuery,
          success: described(Schema.Array(IndexingWarningInfo), "Indexing warnings"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.warnings",
            summary: "Get indexing warnings",
            description: "Retrieve code indexing warnings for the active project or session.",
          }),
        ),
        HttpApiEndpoint.post("rescan", IndexingPaths.rescan, {
          query: IndexingSessionQuery,
          success: described(IndexingStatusInfo, "Indexing status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.rescan",
            summary: "Trigger indexing rescan",
            description: "Trigger an incremental rescan for the active project or session.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.get("models", IndexingPaths.models, {
          query: WorkspaceRoutingQuery,
          success: described(KiloEmbeddingModelCatalog, "Kilo embedding model catalog"),
          error: AccountUnavailable,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.models",
            summary: "List Kilo embedding models",
            description: "Retrieve the embedding models available through the active Kilo account.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.put("consent", IndexingPaths.consent, {
          query: WorkspaceRoutingQuery,
          payload: IndexingConsent,
          success: described(IndexingStatusInfo, "Indexing status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.consent",
            summary: "Set indexing consent",
            description: "Set machine-local code indexing consent for the active project.",
          }),
        ),
        HttpApiEndpoint.get("databases", IndexingPaths.databases, {
          query: WorkspaceRoutingQuery,
          success: described(VectorDatabaseListResponse, "Vector databases and collections"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.databases",
            summary: "List vector databases",
            description: "List all discovered LanceDB vector databases and saved multi-folder collections.",
          }),
        ),
        HttpApiEndpoint.post("createDatabase", IndexingPaths.databases, {
          query: WorkspaceRoutingQuery,
          payload: VectorDatabaseCreatePayload,
          success: described(VectorDatabaseMutationResponse, "Created vector database"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.createDatabase",
            summary: "Create vector database",
            description: "Create a single-folder, multi-folder, or whole-workspace vector database/collection.",
          }),
        ),
        HttpApiEndpoint.post("databaseAction", IndexingPaths.databaseAction, {
          query: WorkspaceRoutingQuery,
          payload: VectorDatabaseActionPayload,
          success: described(VectorDatabaseMutationResponse, "Database action result"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.databaseAction",
            summary: "Run vector database action",
            description: "Start, pause, rescan, compact, prune, clear, or delete a vector database.",
          }),
        ),
        HttpApiEndpoint.post("mergeDatabases", IndexingPaths.databaseMerge, {
          query: WorkspaceRoutingQuery,
          payload: VectorDatabaseMergePayload,
          success: described(VectorDatabaseMutationResponse, "Merged vector database result"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.mergeDatabases",
            summary: "Merge vector databases",
            description:
              "Merge two or more vector databases into a virtual collection or physical snapshot copy while keeping originals intact.",
          }),
        ),
      )
      .add(
        HttpApiEndpoint.post("fleetVectorDatabases", IndexingPaths.databaseFleet, {
          query: WorkspaceRoutingQuery,
          payload: FleetVectorDatabasesPayload,
          success: described(VectorDatabaseMutationResponse, "Fleet vector database result"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "indexing.fleetVectorDatabases",
            summary: "Run fleet vector database action",
            description:
              "Queue folder indexing, rescan, compaction, prune, or clean jobs, or cancel or pause the queue.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "indexing",
          description: "Kilo indexing routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "kilo HttpApi",
      version: "0.0.1",
      description: "Kilo HttpApi surface.",
    }),
  )
