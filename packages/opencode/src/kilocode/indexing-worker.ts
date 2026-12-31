import type { CodeIndexManager, IVectorStore } from "@kilocode/kilo-indexing/engine"
import { AsyncLocalStorage } from "node:async_hooks"
import fs from "node:fs"
import path from "node:path"
import { format } from "node:util"
import {
  decodeError,
  encodeError,
  type Request,
  type Message,
  type EmbeddingInput,
  type EmbeddingReply,
  type EmbeddingResponse,
  type Log,
  type MaintainInput,
  type MaintainResult,
} from "./indexing-worker-protocol"
import { parseQdrantWarning } from "./indexing-warning"

type Entry = {
  manager: CodeIndexManager
  progress: { dispose(): void }
  telemetry: { dispose(): void }
}

type Gate = PromiseWithResolvers<EmbeddingResponse | undefined> & { key: string }

type MaintainRecord = {
  key: string
  dbPath: string
  operationIds: Set<string>
  promise: Promise<MaintainResult>
}

const managers = new Map<string, Entry>()
const context = new AsyncLocalStorage<string>()
const queues = new Map<string, Promise<void>>()
const pending = new Map<number, Gate>()
const epochs = new Map<string, number>()
const cancelledOperations = new Set<string>()
const activeOperations = new Set<string>()
const inFlightMaintain = new Map<string, MaintainRecord>()
let maintenanceChain: Promise<void> = Promise.resolve()
let next = 0

function send(message: Message) {
  postMessage(message)
}

function write(level: Log["level"], args: unknown[]) {
  const key = context.getStore()
  const message = format(...args)
  send({ type: "event", key, event: "log", data: { level, message } })
  if (level !== "warn") return
  const warning = parseQdrantWarning(message)
  if (warning) send({ type: "event", key, event: "warning", data: warning })
}

console.debug = (...args) => write("debug", args)
console.info = (...args) => write("info", args)
console.log = (...args) => write("info", args)
console.warn = (...args) => write("warn", args)
console.error = (...args) => write("error", args)

function bumpEpoch(key: string): number {
  const value = (epochs.get(key) ?? 0) + 1
  epochs.set(key, value)
  return value
}

function abortPendingForKey(key: string) {
  for (const [id, gate] of pending.entries()) {
    if (gate.key !== key) continue
    pending.delete(id)
    gate.reject(new Error("Indexing configuration is no longer current."))
  }
}

function markOperationCancelled(operationId: string) {
  cancelledOperations.add(operationId)
  if (cancelledOperations.size > 1024) {
    const oldest = cancelledOperations.values().next().value
    if (oldest !== undefined) cancelledOperations.delete(oldest)
  }
}

function isRecordCancelled(record: MaintainRecord): boolean {
  if (record.operationIds.size === 0) return false
  for (const id of record.operationIds) {
    if (!cancelledOperations.has(id)) return false
  }
  return true
}

function enqueueGlobalMaintenance<T>(run: () => Promise<T>): Promise<T> {
  // Global concurrency-1 FIFO across all maintenance operations in this worker; rejection never poisons chain.
  const task = maintenanceChain.then(run, run)
  maintenanceChain = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function canonicalDbPath(p: string): string {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    try {
      return fs.realpathSync(resolved)
    } catch {
      return resolved
    }
  }
}

function findLiveByDbPath(resolvedDb: string): { manager: CodeIndexManager; store: IVectorStore } | undefined {
  const target = canonicalDbPath(resolvedDb)
  for (const entry of managers.values()) {
    const store = entry.manager.getVectorStore()
    const dbPath = store?.databasePath
    if (store && dbPath && canonicalDbPath(dbPath) === target) {
      return { manager: entry.manager, store }
    }
  }
  return undefined
}

async function executeMaintain(
  input: MaintainInput,
  resolvedDb: string,
  record: MaintainRecord,
): Promise<MaintainResult> {
  const cancelled = () => isRecordCancelled(record)

  // Test-only bounded delay seam (never exposed in HTTP schemas).
  if (typeof input.testDelayMs === "number" && Number.isFinite(input.testDelayMs)) {
    const ms = Math.min(2_000, Math.max(0, Math.round(input.testDelayMs)))
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms))
  }

  const engine = await import("@kilocode/kilo-indexing/engine")
  const measureBytes = () => engine.measureDirectorySizeBytes(resolvedDb).catch(() => 0)

  const live = findLiveByDbPath(resolvedDb)
  if (live) {
    if (live.manager.isScanInProgress()) {
      const bytes = await measureBytes()
      return {
        removedFiles: 0,
        removedChunks: 0,
        beforeBytes: bytes,
        afterBytes: bytes,
        reclaimedBytes: 0,
        skipped: "scan_in_progress",
      }
    }
    if (cancelled() || typeof live.store.maintainTables !== "function") {
      const bytes = await measureBytes()
      return {
        removedFiles: 0,
        removedChunks: 0,
        beforeBytes: bytes,
        afterBytes: bytes,
        reclaimedBytes: 0,
        skipped: cancelled() ? "cancelled" : "not_indexed",
      }
    }

    const cacheManager = live.manager.getCacheManager()
    const unitDir = live.manager.unitDir || input.unitDir
    // Live manager owns its CacheManager in memory: sync via deleteHash + flush, never write cache JSON behind it.
    const result = await live.store.maintainTables({
      prune: input.prune,
      compact: input.compact,
      unitDir,
      ancestorRoot: input.ancestorRoot,
      retentionMs: input.retentionMs,
      isCancelled: () => cancelled() || live.manager.isScanInProgress(),
      ...(cacheManager
        ? {
            syncCacheKey: (abs: string) => cacheManager.deleteHash(abs),
            flushCache: () => cacheManager.flush(),
          }
        : {}),
    })
    // Sidecar maintenance history is recorded by the main-thread caller (single writer), never here.
    return result.skipped === "cancelled" || cancelled() ? { ...result, skipped: "cancelled" } : result
  }

  // Guard against a manager for the same unitDir currently mid-init/scan before its store handle resolved.
  for (const entry of managers.values()) {
    if (canonicalDbPath(entry.manager.unitDir) === canonicalDbPath(input.unitDir) && entry.manager.isScanInProgress()) {
      const bytes = await measureBytes()
      return {
        removedFiles: 0,
        removedChunks: 0,
        beforeBytes: bytes,
        afterBytes: bytes,
        reclaimedBytes: 0,
        skipped: "scan_in_progress",
      }
    }
  }

  // Non-live offline path: never creates dirs/tables, never touches metadata completion flags.
  // Sidecar maintenance history is intentionally NOT recorded in the worker (main caller is the single writer).
  return engine.maintainOfflineVectorDatabase({
    dbPath: resolvedDb,
    unitDir: path.resolve(input.unitDir),
    ancestorRoot: input.ancestorRoot,
    cachePath: input.cachePath,
    prune: input.prune,
    compact: input.compact,
    retentionMs: input.retentionMs,
    isCancelled: cancelled,
  })
}

function runMaintain(request: Extract<Request, { method: "maintain" }>): Promise<MaintainResult> {
  const input = request.input
  if (typeof input.dbPath !== "string" || !input.dbPath.trim()) {
    return Promise.reject(new Error("maintain requires a non-empty dbPath"))
  }
  if (typeof input.unitDir !== "string" || !input.unitDir.trim()) {
    return Promise.reject(new Error("maintain requires a non-empty unitDir"))
  }
  const resolvedDb = canonicalDbPath(input.dbPath)
  activeOperations.add(input.operationId)
  const dedupeKey = `${resolvedDb}\0${input.prune ? 1 : 0}\0${input.compact ? 1 : 0}`
  const existing = inFlightMaintain.get(dedupeKey)
  if (existing) {
    existing.operationIds.add(input.operationId)
    return existing.promise.finally(() => activeOperations.delete(input.operationId))
  }

  const record: MaintainRecord = {
    key: dedupeKey,
    dbPath: resolvedDb,
    operationIds: new Set([input.operationId]),
    promise: undefined as unknown as Promise<MaintainResult>,
  }
  const task = enqueueGlobalMaintenance(() => executeMaintain(input, resolvedDb, record)).finally(() => {
    for (const id of record.operationIds) cancelledOperations.delete(id)
    if (inFlightMaintain.get(dedupeKey) === record) inFlightMaintain.delete(dedupeKey)
  })
  record.promise = task
  inFlightMaintain.set(dedupeKey, record)
  return task.finally(() => activeOperations.delete(input.operationId))
}

async function dispose(key: string) {
  bumpEpoch(key)
  abortPendingForKey(key)
  const entry = managers.get(key)
  if (!entry) return
  managers.delete(key)

  const store = entry.manager.getVectorStore()
  const dbPath = store?.databasePath
  if (dbPath) {
    const resolved = canonicalDbPath(dbPath)
    for (const rec of inFlightMaintain.values()) {
      if (rec.dbPath === resolved) {
        for (const id of rec.operationIds) markOperationCancelled(id)
      }
    }
  }

  entry.progress.dispose()
  entry.telemetry.dispose()
  await entry.manager.dispose()
}

function dispatch(request: Extract<Request, { method: "init" }>, input: EmbeddingInput) {
  const id = next++
  const gate = Object.assign(Promise.withResolvers<EmbeddingResponse | undefined>(), { key: request.key })
  pending.set(id, gate)
  send({ type: "embedding", id, key: request.key, generation: request.input.generation, ...input })
  return gate.promise
}

async function init(request: Extract<Request, { method: "init" }>) {
  await dispose(request.key)
  const epoch = epochs.get(request.key) ?? 0
  if (request.input.lancedbPath) process.env.KILO_LANCEDB_PATH = request.input.lancedbPath
  const [engine, status] = await Promise.all([
    import("@kilocode/kilo-indexing/engine"),
    import("@kilocode/kilo-indexing/status"),
  ])
  if ((epochs.get(request.key) ?? 0) !== epoch) {
    send({ type: "result", id: request.id, method: "init", ok: true, value: status.disabledIndexingStatus() })
    return
  }
  const manager = new engine.CodeIndexManager(
    request.input.directory,
    request.input.root,
    request.input.baselineDirectory,
    request.input.managed
      ? {
          async managed(body, validationTimeoutMs) {
            const response = await dispatch(request, { body, validationTimeoutMs })
            if (!response) throw new Error("Managed indexing transport did not return a response.")
            return new Response(response.body, { status: response.status })
          },
        }
      : {
          async beforeEmbedding() {
            await dispatch(request, {})
          },
        },
    request.input.ancestorRoot,
  )
  const progress = manager.onProgressUpdate.on(() => {
    send({ type: "event", key: request.key, event: "status", data: status.normalizeIndexingStatus(manager) })
  })
  const telemetry = manager.onTelemetry.on((data) => {
    send({ type: "event", key: request.key, event: "telemetry", data })
  })
  const entry: Entry = { manager, progress, telemetry }
  managers.set(request.key, entry)
  await manager.initialize(request.input.config)
  if ((epochs.get(request.key) ?? 0) !== epoch) {
    if (managers.get(request.key) === entry) managers.delete(request.key)
    progress.dispose()
    telemetry.dispose()
    await manager.dispose().catch(() => undefined)
    send({ type: "result", id: request.id, method: "init", ok: true, value: status.disabledIndexingStatus() })
    return
  }
  send({ type: "result", id: request.id, method: "init", ok: true, value: status.normalizeIndexingStatus(manager) })
}

async function handle(request: Request) {
  try {
    if (request.method === "dispose") {
      await dispose(request.key)
      send({ type: "result", id: request.id, method: "dispose", ok: true, value: undefined })
      return
    }

    if (request.method === "maintain") {
      const value = await runMaintain(request)
      send({ type: "result", id: request.id, method: "maintain", ok: true, value })
      return
    }

    if (request.method === "cancelMaintain") {
      if (activeOperations.has(request.input.operationId)) markOperationCancelled(request.input.operationId)
      send({ type: "result", id: request.id, method: "cancelMaintain", ok: true, value: {} })
      return
    }

    if (request.method === "searchVector") {
      const engine = await import("@kilocode/kilo-indexing/engine")
      const value = await engine.searchLanceDbStoreReadOnly(request.input)
      send({ type: "result", id: request.id, method: "searchVector", ok: true, value })
      return
    }

    if (request.method === "cancel") {
      // Non-retiring scan cancel for ONLY this unit key; out-of-band so it bypasses busy per-key queues.
      managers.get(request.key)?.manager.cancelIndexing()
      send({ type: "result", id: request.id, method: "cancel", ok: true, value: {} })
      return
    }

    if (request.method === "search") {
      const value = await managers
        .get(request.key)
        ?.manager.searchIndex(request.input.query, request.input.directoryPrefix)
      send({ type: "result", id: request.id, method: "search", ok: true, value: value ?? [] })
      return
    }

    if (request.method === "rescan") {
      const entry = managers.get(request.key)
      const status = await import("@kilocode/kilo-indexing/status")
      if (!entry) {
        send({
          type: "result",
          id: request.id,
          method: "rescan",
          ok: true,
          value: status.disabledIndexingStatus(),
        })
        return
      }
      await entry.manager.startRescan()
      send({
        type: "result",
        id: request.id,
        method: "rescan",
        ok: true,
        value: status.normalizeIndexingStatus(entry.manager),
      })
      return
    }

    await init(request)
  } catch (err) {
    send({ type: "result", id: request.id, method: request.method, ok: false, error: encodeError(err) })
  }
}

onmessage = (event: MessageEvent<Request | EmbeddingReply>) => {
  const request = event.data
  if (request.type === "embedding-reply") {
    const gate = pending.get(request.id)
    pending.delete(request.id)
    if (request.ok) gate?.resolve(request.response)
    else gate?.reject(decodeError(request.error))
    return
  }
  // Execute dispose, maintenance, and cancel out-of-band so a wedged init/scan/rescan cannot block them.
  if (
    request.method === "dispose" ||
    request.method === "maintain" ||
    request.method === "cancelMaintain" ||
    request.method === "searchVector" ||
    request.method === "cancel"
  ) {
    void context.run(request.key, () => handle(request))
    return
  }
  const prior = queues.get(request.key) ?? Promise.resolve()
  const task = prior.then(() => context.run(request.key, () => handle(request)))
  const queued = task.finally(() => {
    if (queues.get(request.key) === queued) queues.delete(request.key)
  })
  queues.set(request.key, queued)
}
