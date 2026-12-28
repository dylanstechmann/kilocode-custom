import { GlobalBus } from "@/bus/global"
import type { DisposeReason } from "@/effect/instance-registry" // kilocode_change
import { InstanceStore } from "@/project/instance-store"
import { Effect } from "effect"
import { Event } from "./event"

export const emitGlobalDisposed = Effect.sync(() =>
  GlobalBus.emit("event", {
    directory: "global",
    payload: {
      type: Event.Disposed.type,
      properties: {},
    },
  }),
)

export const disposeAllInstancesAndEmitGlobalDisposed = Effect.fn("Server.disposeAllInstancesAndEmitGlobalDisposed")(
  // kilocode_change start
  function* (options?: { swallowErrors?: boolean; reason?: DisposeReason }) {
    const store = yield* InstanceStore.Service
    yield* Effect.gen(function* () {
      yield* options?.swallowErrors
        ? store
            .disposeAll(options?.reason)
            .pipe(Effect.catchCause((cause) => Effect.logWarning("global disposal failed", { cause })))
        : store.disposeAll(options?.reason)
      yield* emitGlobalDisposed
    }).pipe(Effect.uninterruptible)
  },
  // kilocode_change end
)

export * as GlobalLifecycle from "./global-lifecycle"
