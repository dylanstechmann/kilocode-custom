import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { sanitizeShortError } from "@kilocode/kilo-indexing/engine"
import { EffectBridge } from "@/effect/bridge"
import { InstanceHttpApi } from "@/server/routes/instance/httpapi/api"
import { denyUnsupportedKiloOperation } from "@/kilocode/account/http"
import { parseSessionIndexing, type SessionIndexingOverride } from "@/kilocode/session-indexing"

function decodeOverride(raw?: string): SessionIndexingOverride | null | undefined {
  if (raw === undefined) return undefined
  try {
    return parseSessionIndexing(JSON.parse(raw))
  } catch {
    return null
  }
}

export const indexingHandlers = HttpApiBuilder.group(InstanceHttpApi, "indexing", (handlers) =>
  Effect.gen(function* () {
    const mod = yield* Effect.promise(() => import("@/kilocode/indexing"))
    const status = Effect.fn("IndexingHttpApi.status")(function* (ctx: {
      query: { sessionID?: string; override?: string }
    }) {
      const override = decodeOverride(ctx.query.override)
      // HTTP GET with an override query parameter must be strictly read-only so GET requests
      // cannot bypass workspace consent or spawn indexing workers.
      const readOnly = ctx.query.override !== undefined
      return yield* EffectBridge.fromPromise(() =>
        mod.KiloIndexing.current(ctx.query.sessionID, override, readOnly ? { readOnly: true } : undefined),
      )
    })
    const consent = Effect.fn("IndexingHttpApi.consent")(function* (ctx: { payload: { enabled: boolean } }) {
      yield* EffectBridge.fromPromise(() => mod.KiloIndexing.setConsent(ctx.payload.enabled))
      return yield* EffectBridge.fromPromise(() => mod.KiloIndexing.current())
    })
    const models = Effect.fn("IndexingHttpApi.models")(function* () {
      yield* denyUnsupportedKiloOperation
      return yield* EffectBridge.fromPromise(() => mod.KiloIndexing.models())
    })
    const warnings = Effect.fn("IndexingHttpApi.warnings")(function* (ctx: {
      query: { sessionID?: string; override?: string }
    }) {
      return yield* EffectBridge.fromPromise(() =>
        mod.KiloIndexing.warnings(ctx.query.sessionID, decodeOverride(ctx.query.override), { readOnly: true }),
      )
    })
    const rescan = Effect.fn("IndexingHttpApi.rescan")(function* (ctx: {
      query: { sessionID?: string; override?: string }
    }) {
      return yield* EffectBridge.fromPromise(() =>
        mod.KiloIndexing.rescan(ctx.query.sessionID, decodeOverride(ctx.query.override)),
      )
    })
    const databases = Effect.fn("IndexingHttpApi.databases")(function* () {
      return yield* EffectBridge.fromPromise(() => mod.KiloIndexing.listDatabases())
    })
    const createDatabase = Effect.fn("IndexingHttpApi.createDatabase")(function* (ctx: {
      payload: {
        name?: string
        includePaths: string[]
        provider?: any
        model?: string | null
        dimension?: number | null
        watcherMode?: "live" | "manual"
        startNow?: boolean
      }
    }) {
      return yield* EffectBridge.fromPromise(async () => {
        try {
          const res = await mod.KiloIndexing.createDatabase(ctx.payload)
          return { ok: true, message: res.message, databases: res.databases }
        } catch (err) {
          const listed = await mod.KiloIndexing.listDatabases().catch(() => ({ databases: [] }))
          return { ok: false, message: err instanceof Error ? err.message : String(err), databases: listed.databases }
        }
      })
    })
    const databaseAction = Effect.fn("IndexingHttpApi.databaseAction")(function* (ctx: {
      payload: { id: string; action: "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete" }
    }) {
      return yield* EffectBridge.fromPromise(async () => {
        try {
          return await mod.KiloIndexing.runDatabaseAction(ctx.payload)
        } catch (err) {
          const listed = await mod.KiloIndexing.listDatabases().catch(() => ({ databases: [] }))
          return { ok: false, message: err instanceof Error ? err.message : String(err), databases: listed.databases }
        }
      })
    })
    const mergeDatabases = Effect.fn("IndexingHttpApi.mergeDatabases")(function* (ctx: {
      payload: { name: string; sourceIds: string[]; mode: "virtual" | "physical" }
    }) {
      return yield* EffectBridge.fromPromise(async () => {
        try {
          const res = await mod.KiloIndexing.mergeDatabases(ctx.payload)
          return { ok: true, message: res.message, databases: res.databases }
        } catch (err) {
          const listed = await mod.KiloIndexing.listDatabases().catch(() => ({ databases: [] }))
          return { ok: false, message: err instanceof Error ? err.message : String(err), databases: listed.databases }
        }
      })
    })

    const fleetVectorDatabases = Effect.fn("IndexingHttpApi.fleetVectorDatabases")(function* (ctx: {
      payload: {
        action: "index" | "rescan" | "compact" | "prune" | "clean" | "cancel" | "pause"
        includePaths?: string[]
        priorityPaths?: string[]
        provider?:
          | "kilo"
          | "openai"
          | "ollama"
          | "openai-compatible"
          | "gemini"
          | "mistral"
          | "vercel-ai-gateway"
          | "bedrock"
          | "openrouter"
          | "voyage"
        model?: string | null
        dimension?: number | null
        includeRootFallback?: boolean
        jobId?: string
      }
    }) {
      return yield* EffectBridge.fromPromise(async () => {
        try {
          return await mod.KiloIndexing.fleetDatabaseAction(ctx.payload)
        } catch (err) {
          const listed = await mod.KiloIndexing.listDatabases().catch(() => ({ databases: [] }))
          const raw = err instanceof Error ? err.message : String(err)
          return { ok: false, message: sanitizeShortError(raw) || "Fleet action failed", databases: listed.databases }
        }
      })
    })

    return handlers
      .handle("status", status)
      .handle("consent", consent)
      .handle("models", models)
      .handle("warnings", warnings)
      .handle("rescan", rescan)
      .handle("databases", databases)
      .handle("createDatabase", createDatabase)
      .handle("databaseAction", databaseAction)
      .handle("fleetVectorDatabases", fleetVectorDatabases)
      .handle("mergeDatabases", mergeDatabases)
  }),
)
