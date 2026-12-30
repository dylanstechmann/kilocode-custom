import { EffectBridge } from "@/effect/bridge"
import type { DisposeReason } from "@/effect/instance-registry" // kilocode_change
import type { InstanceContext } from "@/project/instance-context"
import { InstanceStore } from "@/project/instance-store"
import { Effect } from "effect"
import { HttpEffect, HttpMiddleware, HttpServerRequest } from "effect/unstable/http"

type MarkedInstance = {
  ctx: InstanceContext
  store: InstanceStore.Interface
  bridge: EffectBridge.Shape
  reason?: DisposeReason // kilocode_change
}

// Disposal is requested by an endpoint handler, but must run from the outer
// server middleware after the response has been produced. The original Request
// object is the stable handoff key between those two phases.
const disposeAfterResponse = new WeakMap<object, MarkedInstance>()

// kilocode_change start
const mark = (ctx: InstanceContext, reason?: DisposeReason) =>
  Effect.gen(function* () {
    return { ctx, store: yield* InstanceStore.Service, bridge: yield* EffectBridge.make(), reason }
  })

export const markInstanceForDisposal = (ctx: InstanceContext, reason?: DisposeReason) =>
  Effect.gen(function* () {
    const marked = yield* mark(ctx, reason)
    // kilocode_change end
    return yield* HttpEffect.appendPreResponseHandler((request, response) =>
      Effect.sync(() => {
        // The response is sent before disposeMiddleware performs the teardown.
        disposeAfterResponse.set(request.source, marked)
        return response
      }),
    )
  })

export const markInstanceForReload = (ctx: InstanceContext, next: InstanceStore.LoadInput) =>
  Effect.gen(function* () {
    const marked = yield* mark(ctx)
    return yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.as(Effect.uninterruptible(marked.bridge.run(marked.store.reload(next))), response),
    )
  })

// kilocode_change start - lightweight slow HTTP route telemetry (excludes SSE streams)
const SLOW_ROUTE_MS = 500
// kilocode_change end

export const disposeMiddleware: HttpMiddleware.HttpMiddleware = (effect) =>
  Effect.gen(function* () {
    const started = Date.now() // kilocode_change
    const response = yield* effect
    const request = yield* HttpServerRequest.HttpServerRequest
    // kilocode_change start - warn on slow non-streaming HTTP routes
    const durationMs = Date.now() - started
    const contentType = response.headers["content-type"] ?? ""
    if (durationMs >= SLOW_ROUTE_MS && !contentType.includes("text/event-stream")) {
      const pathname = request.url.split("?", 1)[0]
      yield* Effect.logWarning("slow http route", {
        method: request.method,
        pathname,
        status: response.status,
        durationMs,
      })
    }
    // kilocode_change end
    const marked = disposeAfterResponse.get(request.source)
    if (!marked) return response
    disposeAfterResponse.delete(request.source)
    yield* Effect.uninterruptible(marked.bridge.run(marked.store.dispose(marked.ctx, marked.reason))).pipe( // kilocode_change
      Effect.catchCause((cause) => Effect.logWarning("instance disposal failed", { cause })),
    )
    return response
  })
