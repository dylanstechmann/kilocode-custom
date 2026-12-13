import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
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
      return yield* EffectBridge.fromPromise(() =>
        mod.KiloIndexing.current(ctx.query.sessionID, decodeOverride(ctx.query.override)),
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
        mod.KiloIndexing.warnings(ctx.query.sessionID, decodeOverride(ctx.query.override)),
      )
    })
    const rescan = Effect.fn("IndexingHttpApi.rescan")(function* (ctx: {
      query: { sessionID?: string; override?: string }
    }) {
      return yield* EffectBridge.fromPromise(() =>
        mod.KiloIndexing.rescan(ctx.query.sessionID, decodeOverride(ctx.query.override)),
      )
    })

    return handlers
      .handle("status", status)
      .handle("consent", consent)
      .handle("models", models)
      .handle("warnings", warnings)
      .handle("rescan", rescan)
  }),
)
