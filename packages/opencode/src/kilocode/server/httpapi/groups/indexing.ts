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

export const IndexingPaths = {
  status: `${root}/status`,
  consent: `${root}/consent`,
  models: `${root}/models`,
  warnings: `${root}/warnings`,
  rescan: `${root}/rescan`,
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
