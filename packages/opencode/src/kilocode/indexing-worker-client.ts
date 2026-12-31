import type {
  IndexingConfigInput,
  IndexingTelemetryEvent,
  VectorStoreSearchResult,
} from "@kilocode/kilo-indexing/engine"
import type { IndexingStatus } from "@kilocode/kilo-indexing/status"
import { zeroID } from "@opencode-ai/core/kilocode/zero-id"
import path from "node:path"
import {
  decodeError,
  encodeError,
  type Embedding,
  type EmbeddingOutcome,
  type EmbeddingReply,
  type EmbeddingResponse,
  type Event,
  type Log,
  type MaintainInput,
  type MaintainResult,
  type Message,
  type Request,
  type Result,
  type SearchVectorInput,
} from "./indexing-worker-protocol"

export type { MaintainInput, MaintainResult, SearchVectorInput } from "./indexing-worker-protocol"
export type SearchVectorHit = VectorStoreSearchResult
import type { IndexingWarning } from "./indexing-warning"

declare global {
  const KILO_INDEXING_WORKER_PATH: string
}

export namespace IndexingWorker {
  export type Transport =
    | { beforeEmbedding(): Promise<void> }
    | {
        managed(body: string, signal: AbortSignal, validationTimeoutMs?: number): Promise<EmbeddingResponse>
        checkCurrent(): void
      }

  export type Hooks = {
    status(status: IndexingStatus): void
    telemetry(event: IndexingTelemetryEvent): void
    warning(warning: IndexingWarning): void
    log(event: Log): void
    failure(err: unknown): void
    transport?: Transport
  }

  export type Driver = {
    init(input: IndexingConfigInput, baselineDirectory?: string, ancestorRoot?: string): Promise<IndexingStatus>
    search(query: string, directoryPrefix?: string): Promise<VectorStoreSearchResult[]>
    rescan?(): Promise<IndexingStatus>
    dispose(): Promise<void>
  }

  export type Factory = (directory: string, root: string, hooks: Hooks, key?: string) => Driver

  type Host = Driver & {
    use(hooks: Hooks): void
    event(message: Event): void
    embedding(message: Embedding, send: (result: EmbeddingOutcome) => void): Promise<void>
    fail(err: unknown): void
  }

  type Outgoing =
    | Omit<Extract<Request, { method: "init" }>, "id">
    | Omit<Extract<Request, { method: "search" }>, "id">
    | Omit<Extract<Request, { method: "rescan" }>, "id">
    | Omit<Extract<Request, { method: "dispose" }>, "id">
    | Omit<Extract<Request, { method: "maintain" }>, "id">
    | Omit<Extract<Request, { method: "cancelMaintain" }>, "id">
    | Omit<Extract<Request, { method: "searchVector" }>, "id">
    | Omit<Extract<Request, { method: "cancel" }>, "id">

  type Channel = {
    task: Worker
    pending: Map<number, { resolve(message: Result): void; reject(err: unknown): void }>
    maintaining: Set<number>
    hosts: Map<string, Host>
    id: number
    stopped: boolean
    teardown(err: unknown): void
  }

  const pool = new Map<string, Host>()
  let shared: Channel | undefined
  let disposeTimeout = 30_000

  const stale = "Indexing configuration is no longer current."

  const channel = () => {
    if (shared && !shared.stopped) return shared

    const file =
      typeof KILO_INDEXING_WORKER_PATH !== "undefined"
        ? KILO_INDEXING_WORKER_PATH
        : new URL("./indexing-worker.ts", import.meta.url)
    const fail = (err: unknown) => {
      if (state.stopped) return
      state.stopped = true
      for (const item of state.pending.values()) item.reject(err)
      state.pending.clear()
      state.maintaining.clear()
      for (const host of state.hosts.values()) host.fail(err)
      state.hosts.clear()
      pool.clear()
      if (shared === state) shared = undefined
    }

    const state: Channel = {
      task: new Worker(file, { ref: false }),
      pending: new Map(),
      maintaining: new Set(),
      hosts: new Map(),
      id: 0,
      stopped: false,
      teardown(err: unknown) {
        if (state.stopped) return
        try {
          state.task.terminate()
        } catch {
          // ignore worker termination errors
        }
        fail(err)
      },
    }

    state.task.onmessage = (event: MessageEvent<Message>) => {
      const message = event.data
      if (message.type === "embedding") {
        const host = state.hosts.get(message.key)
        const send = (result: EmbeddingOutcome) => {
          if (state.stopped) return
          const reply: EmbeddingReply = { type: "embedding-reply", id: message.id, ...result }
          state.task.postMessage(reply, result.ok && result.response?.body ? [result.response.body] : [])
        }
        if (!host) {
          send({ ok: false, error: encodeError(new Error(stale)) })
          return
        }
        void host.embedding(message, send).catch((err) => send({ ok: false, error: encodeError(err) }))
        return
      }
      if (message.type === "event") {
        if (message.key) {
          state.hosts.get(message.key)?.event(message)
          return
        }
        for (const host of state.hosts.values()) host.event(message)
        return
      }

      const request = state.pending.get(message.id)
      if (!request) return
      state.pending.delete(message.id)
      if (message.ok) {
        request.resolve(message)
        return
      }
      request.reject(decodeError(message.error))
    }
    state.task.onerror = (event) => fail(event.error ?? new Error(event.message))
    state.task.addEventListener("close", () => fail(new Error("Indexing worker exited.")))
    shared = state
    return state
  }

  type CallOptions = {
    signal?: AbortSignal
    trackSet?: Set<number>
  }

  const call = <T>(state: Channel, request: Outgoing, read: (message: Result) => T, opts?: CallOptions): Promise<T> => {
    if (state.stopped) return Promise.reject(new Error("Indexing worker is unavailable."))
    const signal = opts?.signal
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Indexing worker request aborted."))
    const id = state.id++
    const message: Request = { ...request, id }
    const deferred = Promise.withResolvers<T>()
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort)
      opts?.trackSet?.delete(id)
    }
    const onAbort = () => {
      if (!state.pending.delete(id)) return
      cleanup()
      deferred.reject(signal?.reason ?? new Error("Indexing worker request aborted."))
    }
    opts?.trackSet?.add(id)
    signal?.addEventListener("abort", onAbort, { once: true })
    state.pending.set(id, {
      resolve(result) {
        cleanup()
        try {
          deferred.resolve(read(result))
        } catch (err) {
          deferred.reject(err)
        }
      },
      reject(err) {
        cleanup()
        deferred.reject(err)
      },
    })
    if (signal?.aborted) {
      onAbort()
      return deferred.promise
    }
    state.task.postMessage(message)
    return deferred.promise
  }

  const cancelMaintainBestEffort = (operationId: string): Promise<void> => {
    const state = channel()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error("cancelMaintain timed out")), 5_000)
    return call(
      state,
      { type: "request", key: `cancelMaintain:${operationId}`, method: "cancelMaintain", input: { operationId } },
      (message) => {
        if (message.ok && message.method === "cancelMaintain") return
        throw new Error("Unexpected cancelMaintain response.")
      },
      { signal: ac.signal },
    )
      .then(() => undefined)
      .finally(() => clearTimeout(timer))
  }

  const worker = (directory: string, root: string, hooks: Hooks, explicitKey?: string): Host => {
    const key = explicitKey ?? zeroID(directory, root)
    const state = channel()
    let active = true
    let callbacks = hooks
    let generation: string | undefined
    let lifetime = new AbortController()

    const host: Host = {
      use(next) {
        callbacks = next
        active = true
        state.hosts.set(key, host)
      },
      event(message) {
        if (!active) return
        if (message.event === "status") callbacks.status(message.data)
        if (message.event === "telemetry") callbacks.telemetry(message.data)
        if (message.event === "warning") callbacks.warning(message.data)
        if (message.event === "log") callbacks.log(message.data)
      },
      async embedding(message, send) {
        const check = () => {
          if (!active || message.generation !== generation || state.hosts.get(key) !== host) throw new Error(stale)
        }
        check()
        const transport = callbacks.transport
        if (message.body === undefined) {
          if (transport && "beforeEmbedding" in transport) await transport.beforeEmbedding()
          check()
          send({ ok: true })
          return
        }
        if (!transport || !("managed" in transport)) throw new Error("Managed indexing transport is unavailable.")
        const response = await transport.managed(message.body, lifetime.signal, message.validationTimeoutMs)
        check()
        transport.checkCurrent()
        send({ ok: true, response })
      },
      fail(err) {
        if (!active) return
        active = false
        lifetime.abort()
        callbacks.failure(err)
      },
      init(config, baselineDirectory, ancestorRoot) {
        lifetime.abort()
        lifetime = new AbortController()
        active = true
        generation = crypto.randomUUID()
        state.hosts.set(key, host)
        return call(
          state,
          {
            type: "request",
            key,
            method: "init",
            input: {
              directory,
              root,
              config,
              baselineDirectory,
              ancestorRoot,
              lancedbPath: process.env.KILO_LANCEDB_PATH,
              managed: !!callbacks.transport && "managed" in callbacks.transport,
              generation,
            },
          },
          (message) => {
            if (message.ok && message.method === "init") return message.value
            throw new Error("Unexpected indexing worker init response.")
          },
        )
      },
      search(query, directoryPrefix) {
        return call(state, { type: "request", key, method: "search", input: { query, directoryPrefix } }, (message) => {
          if (message.ok && message.method === "search") return message.value
          throw new Error("Unexpected indexing worker search response.")
        })
      },
      rescan() {
        return call(state, { type: "request", key, method: "rescan", input: undefined }, (message) => {
          if (message.ok && message.method === "rescan") return message.value
          throw new Error("Unexpected indexing worker rescan response.")
        })
      },
      async dispose() {
        if (!active || state.stopped) return
        active = false
        lifetime.abort()
        if (state.hosts.get(key) === host) state.hosts.delete(key)
        if (pool.get(key) === host) pool.delete(key)
        const ac = new AbortController()
        const timeoutMs = disposeTimeout
        const timer = setTimeout(() => {
          ac.abort(new Error("Indexing worker reset timed out"))
        }, timeoutMs)
        try {
          await call(
            state,
            { type: "request", key, method: "dispose", input: undefined },
            (message) => {
              if (message.ok && message.method === "dispose") return message.value
              throw new Error("Unexpected indexing worker dispose response.")
            },
            { signal: ac.signal },
          )
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          if (ac.signal.aborted || message.includes("timed out")) {
            // Detach only this unit's pending dispose; tear down the shared worker only when nothing else uses it.
            try {
              callbacks.log({
                level: "warn",
                message: `Indexing worker dispose timed out after ${timeoutMs}ms for ${key}; detaching only this unit.`,
              })
            } catch (logErr) {
              console.error("Failed to log indexing dispose timeout warning", logErr)
            }
            if (state.hosts.size === 0 && state.pending.size === 0 && state.maintaining.size === 0) {
              state.teardown(err)
            }
            return
          }
          callbacks.failure(err)
        } finally {
          clearTimeout(timer)
          if (state.hosts.get(key) === host) state.hosts.delete(key)
          if (pool.get(key) === host) pool.delete(key)
        }
      },
    }
    state.hosts.set(key, host)
    return host
  }

  let factory: Factory | undefined

  export function create(directory: string, root: string, hooks: Hooks, explicitKey?: string) {
    if (factory) return factory(directory, root, hooks, explicitKey)
    const key = explicitKey ?? zeroID(directory, root)
    const existing = pool.get(key)
    if (existing) {
      existing.use(hooks)
      return existing
    }
    const next = worker(directory, root, hooks, key)
    pool.set(key, next)
    return next
  }

  export function override(next?: Factory) {
    factory = next
  }

  export function setDisposeTimeoutForTests(ms?: number) {
    disposeTimeout = ms && ms > 0 ? ms : 30_000
  }

  export async function maintainVector(
    input: MaintainInput,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<MaintainResult> {
    const state = channel()
    const timeoutMs = opts?.timeoutMs ?? 120_000
    const ac = new AbortController()
    let timedOut = false
    let externalAborted = false
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort(new Error(`Indexing maintain timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    const onOuterAbort = () => {
      externalAborted = true
      ac.abort(opts?.signal?.reason ?? new Error("Indexing maintain aborted."))
    }
    if (opts?.signal?.aborted) onOuterAbort()
    else opts?.signal?.addEventListener("abort", onOuterAbort, { once: true })
    try {
      return await call(
        state,
        { type: "request", key: `maintain:${path.resolve(input.dbPath)}`, method: "maintain", input },
        (message) => {
          if (message.ok && message.method === "maintain") return message.value
          throw new Error("Unexpected indexing worker maintain response.")
        },
        { signal: ac.signal, trackSet: state.maintaining },
      )
    } catch (err) {
      if (timedOut || externalAborted) {
        // Best-effort cancelMaintain for timed-out or externally aborted operation; never tear down the shared worker.
        await cancelMaintainBestEffort(input.operationId).catch(() => undefined)
      }
      throw err
    } finally {
      clearTimeout(timer)
      opts?.signal?.removeEventListener("abort", onOuterAbort)
    }
  }

  export async function searchVector(
    input: SearchVectorInput,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SearchVectorHit[]> {
    const state = channel()
    const timeoutMs = opts?.timeoutMs ?? 10_000
    const ac = new AbortController()
    const timer = setTimeout(
      () => ac.abort(new Error(`Indexing searchVector timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    const onOuterAbort = () => {
      ac.abort(opts?.signal?.reason ?? new Error("Indexing searchVector aborted."))
    }
    if (opts?.signal?.aborted) onOuterAbort()
    else opts?.signal?.addEventListener("abort", onOuterAbort, { once: true })
    try {
      return await call(
        state,
        { type: "request", key: `searchVector:${path.resolve(input.dbPath)}`, method: "searchVector", input },
        (message) => {
          if (message.ok && message.method === "searchVector") return message.value
          throw new Error("Unexpected indexing worker searchVector response.")
        },
        { signal: ac.signal },
      )
    } finally {
      clearTimeout(timer)
      opts?.signal?.removeEventListener("abort", onOuterAbort)
    }
  }

  export async function cancelUnit(key: string, opts?: { timeoutMs?: number }): Promise<void> {
    const state = channel()
    const timeoutMs = opts?.timeoutMs ?? 5_000
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error(`Indexing cancelUnit timed out after ${timeoutMs}ms`)), timeoutMs)
    try {
      await call(
        state,
        { type: "request", key, method: "cancel", input: {} },
        (message) => {
          if (message.ok && message.method === "cancel") return
          throw new Error("Unexpected indexing worker cancel response.")
        },
        { signal: ac.signal },
      )
    } finally {
      clearTimeout(timer)
    }
  }
}

export const maintainVector = IndexingWorker.maintainVector
export const searchVector = IndexingWorker.searchVector
export const cancelUnit = IndexingWorker.cancelUnit
export const setDisposeTimeoutForTests = IndexingWorker.setDisposeTimeoutForTests
