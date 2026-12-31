import { EmbeddingProblem } from "@kilocode/kilo-indexing/embedding-problem"
import type {
  IndexingConfigInput,
  IndexingTelemetryEvent,
  VectorStoreSearchResult,
} from "@kilocode/kilo-indexing/engine"
import type { IndexingStatus } from "@kilocode/kilo-indexing/status"
import type { IndexingWarning } from "./indexing-warning"

export type InitInput = {
  directory: string
  root: string
  config: IndexingConfigInput
  baselineDirectory?: string
  ancestorRoot?: string
  lancedbPath?: string
  generation: string
  managed: boolean
}

export type MaintainInput = {
  operationId: string
  dbPath: string
  unitDir: string
  cachePath?: string
  ancestorRoot?: string
  prune: boolean
  compact: boolean
  retentionMs?: number
  // test-only bounded delay (clamped 0..2000 ms in worker; never expose in HTTP schemas)
  testDelayMs?: number
}

export type MaintainResult = {
  removedFiles: number
  removedChunks: number
  beforeBytes: number
  afterBytes: number
  reclaimedBytes: number
  skipped?: "scan_in_progress" | "not_indexed" | "cancelled"
}

export type CancelMaintainInput = {
  operationId: string
}

export type SearchVectorInput = {
  dbPath: string
  queryVector: number[]
  directoryPrefix?: string
  minScore: number
  maxResults: number
  allowPartial?: boolean
  expectedProfile?: { provider: string; modelId: string; dimension: number }
}

export type CancelInput = Record<string, never>

export type Request =
  | { type: "request"; id: number; key: string; method: "init"; input: InitInput }
  | {
      type: "request"
      id: number
      key: string
      method: "search"
      input: { query: string; directoryPrefix?: string }
    }
  | { type: "request"; id: number; key: string; method: "rescan"; input: undefined }
  | { type: "request"; id: number; key: string; method: "dispose"; input: undefined }
  | { type: "request"; id: number; key: string; method: "maintain"; input: MaintainInput }
  | { type: "request"; id: number; key: string; method: "cancelMaintain"; input: CancelMaintainInput }
  | { type: "request"; id: number; key: string; method: "searchVector"; input: SearchVectorInput }
  | { type: "request"; id: number; key: string; method: "cancel"; input: {} }

export type Result =
  | { type: "result"; id: number; method: "init"; ok: true; value: IndexingStatus }
  | { type: "result"; id: number; method: "search"; ok: true; value: VectorStoreSearchResult[] }
  | { type: "result"; id: number; method: "rescan"; ok: true; value: IndexingStatus }
  | { type: "result"; id: number; method: "dispose"; ok: true; value: undefined }
  | { type: "result"; id: number; method: "maintain"; ok: true; value: MaintainResult }
  | { type: "result"; id: number; method: "cancelMaintain"; ok: true; value: {} }
  | { type: "result"; id: number; method: "searchVector"; ok: true; value: VectorStoreSearchResult[] }
  | { type: "result"; id: number; method: "cancel"; ok: true; value: {} }
  | { type: "result"; id: number; method: Request["method"]; ok: false; error: WorkerError }

export type Log = {
  level: "debug" | "info" | "warn" | "error"
  message: string
}

export type Event =
  | { type: "event"; key?: string; event: "status"; data: IndexingStatus }
  | { type: "event"; key?: string; event: "telemetry"; data: IndexingTelemetryEvent }
  | { type: "event"; key?: string; event: "warning"; data: IndexingWarning }
  | { type: "event"; key?: string; event: "log"; data: Log }

export type EmbeddingInput = { body?: undefined } | { body: string; validationTimeoutMs?: number }
export type Embedding = { type: "embedding"; id: number; key: string; generation: string } & EmbeddingInput
export type EmbeddingResponse = { status: number; body: ArrayBuffer | null }
export type EmbeddingOutcome = { ok: true; response?: EmbeddingResponse } | { ok: false; error: WorkerError }
export type EmbeddingReply = { type: "embedding-reply"; id: number } & EmbeddingOutcome
export type Message = Result | Event | Embedding

type WorkerError =
  | { kind: "error"; message: string }
  | { kind: "retry"; message: string; retryAfterSeconds: number }
  | { kind: "refused"; message: string }

export function encodeError(error: unknown): WorkerError {
  if (!(error instanceof EmbeddingProblem))
    return { kind: "error", message: error instanceof Error ? error.message : String(error) }
  const { message, retryAfterSeconds } = error
  return retryAfterSeconds === undefined ? { kind: "refused", message } : { kind: "retry", message, retryAfterSeconds }
}

export function decodeError(error: WorkerError): Error {
  if (error.kind === "error") return new Error(error.message)
  return new EmbeddingProblem(error.message, error.kind === "retry" ? error.retryAfterSeconds : undefined)
}
