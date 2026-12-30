import z from "zod"
import { createHash } from "crypto"
import path from "path"
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs"
import fs from "node:fs/promises"
import { Effect, Schema } from "effect"
import {
  CacheManager,
  CodeIndexConfigManager,
  CodeIndexServiceFactory,
  KILO_INDEXING_FEATURE,
  LanceDBVectorStore,
  compactVectorDatabase,
  deleteVectorDatabaseFiles,
  discoverVectorDatabases,
  isTransientFsError,
  mergeVectorDatabases,
  pruneVectorDatabase,
  readCollections,
  removeCollection,
  resolveEmbeddingProfile,
  tryAutoSliceSubfolderDatabase,
  upsertCollection,
  type EmbedderProvider,
  type IndexingConfigInput,
  type IndexingTelemetryEvent,
  type MergeSourceDescriptor,
  type OpenRouterProviderSort,
  type VectorDatabaseCollection,
  type VectorDatabaseInfo,
  type VectorStoreSearchResult,
} from "@kilocode/kilo-indexing/engine"
import { EmbeddingProblem } from "@kilocode/kilo-indexing/embedding-problem"
import {
  DEFAULT_MAX_SEARCH_RESULTS,
  normalizeIncludePaths,
  toIndexingConfigInput,
  type IndexingConfig,
  type IndexingWatcherMode,
} from "@kilocode/kilo-indexing/config"
import { hasIndexingPlugin } from "@kilocode/kilo-indexing/detect"
import { ignoredWorkspaceFolders } from "@kilocode/kilo-indexing/root-ignore"
import { IndexingStatus, disabledIndexingStatus } from "@kilocode/kilo-indexing/status"
import { Telemetry, type TelemetryScope } from "@kilocode/kilo-telemetry"
import * as OptionalTelemetry from "@/kilocode/telemetry"
import { fetchKiloEmbeddingModelCatalog, HEADER_FEATURE, resolveKiloGatewayBaseUrl } from "@kilocode/kilo-gateway"
import { allowed, message } from "@opencode-ai/core/kilocode/fff"
import { zeroID } from "@opencode-ai/core/kilocode/zero-id"
import { Instance, type InstanceContext } from "@/kilocode/instance"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { AppRuntime } from "@/effect/app-runtime"
import { Auth } from "@/auth"
import { InstanceRef } from "@/effect/instance-ref"
import { registerAfterDisposer, registerDisposer } from "@/effect/instance-registry"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { NamedError } from "@opencode-ai/core/util/error"
import type { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { Event as IndexingEvent, Warning as IndexingWarningEvent } from "./indexing-event"
import { indexingWarningKey, type IndexingWarning } from "./indexing-warning"
import { IndexingWorker } from "./indexing-worker-client"
import { LanceDBRuntime } from "./lancedb"
import { indexingWithKiloDefault, type KiloIndexingAuth } from "./indexing-auth"
import { primaryWorktree } from "./primary-worktree"
import { parseSessionIndexing, resolveSessionIndexing, type SessionIndexingOverride } from "./session-indexing"
import { mergeSessionTabConfig, resolveSessionTabConfig } from "./session-config"
import * as ManagedInference from "@/kilocode/provider/managed-inference"
import { serveAccount } from "@/kilocode/account/serve"
import { AccountError, GatewayReauthorizationRequired } from "@/kilocode/account/uts"
import { waitForAccount } from "@/kilocode/account/wait"
import { MAX_RETRY_AFTER_SECONDS } from "@/kilocode/account/wire"
import { gatewayBase } from "@/kilocode/provider/uts-gateway"

const log = Log.create({ service: "kilocode-indexing" })
const consent = new Map<string, boolean>()
const missing = () => disabledIndexingStatus("Indexing plugin is not enabled for this workspace.")
const noWorkspace = () =>
  disabledIndexingStatus("Codebase indexing is disabled because no workspace folder is open in VS Code.")
const unsafeRoot = () => disabledIndexingStatus(message)
const noConsent = () =>
  disabledIndexingStatus("Codebase indexing is disabled until you enable it for this project in Kilo Settings.")
const signIn = "Sign in to Kilo to use codebase indexing. Run `kilo account login`."
const reconnect = "Reconnect to Kilo to use codebase indexing. Run `kilo account logout`, then `kilo account login`."
const ACCOUNT_CHECK_MS = 1_000
const CATALOG_TIMEOUT_MS = 10_000
const EMBEDDING_PREPARATION_TIMEOUT_MS = 25_000
const EMBEDDING_REQUEST_TIMEOUT_MS = 600_000
const TRANSIENT_INIT_RETRY_MAX_ATTEMPTS = 3
const TRANSIENT_INIT_RETRY_BASE_MS = 500

function accountProblem(err: unknown) {
  if (err instanceof EmbeddingProblem) return err
  if (err instanceof GatewayReauthorizationRequired) return new EmbeddingProblem(reconnect)
  if (err instanceof ManagedInference.ManagedInferenceError) return new EmbeddingProblem(err.message)
  if (err instanceof AccountError) {
    switch (err.reason) {
      case "inactive":
      case "reconnect_required":
      case "revocation_pending":
        return new EmbeddingProblem(reconnect)
      case "rate_limited":
        return new EmbeddingProblem(
          "Kilo is temporarily limiting requests. Codebase indexing will retry.",
          err.retryAfterSeconds ?? 1,
        )
      case "unavailable":
      case "account_busy":
      case "store_unavailable":
        return new EmbeddingProblem(
          "Kilo is temporarily unavailable. Codebase indexing will retry.",
          err.retryAfterSeconds ?? 1,
        )
      default:
        return new EmbeddingProblem("Kilo refused to authorize codebase indexing. Check your account and settings.")
    }
  }
  return new EmbeddingProblem("Kilo is temporarily unavailable. Codebase indexing will retry.", 1)
}

type IndexingAccount = { version: string } | { disabled?: true; problem: EmbeddingProblem }

async function readIndexingAccount(): Promise<IndexingAccount> {
  try {
    const { state } = await serveAccount.read()
    if (state.state === "signed_in") return { version: state.version }
    if (state.state === "signed_out") return { disabled: true, problem: new EmbeddingProblem(signIn) }
    if (state.state === "pending") {
      return { disabled: true, problem: new EmbeddingProblem("Kilo sign-in is in progress.") }
    }
    return { problem: accountProblem(new AccountError("", state.reason, state.retryAfterSeconds)) }
  } catch (err) {
    return { problem: accountProblem(err) }
  }
}

function accountRevision() {
  try {
    return serveAccount.revision()
  } catch {
    return undefined
  }
}

function retrySeconds(value?: string) {
  if (!value) return 1
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1_000)
  return Math.max(1, Math.min(MAX_RETRY_AFTER_SECONDS, seconds || 1))
}

export const IndexingModelError = NamedError.create("IndexingModelError", {
  model: Schema.String,
})

const baselineDirectory = Effect.fn("KiloIndexing.baselineDirectory")(function* (dir: string) {
  if (Instance.project.vcs !== "git") return undefined
  const checkout = path.resolve(Instance.worktree)
  const main = yield* primaryWorktree(checkout)
  if (!main || checkout === main) return undefined

  const scope = path.relative(checkout, path.resolve(dir))
  if (scope === ".." || scope.startsWith(`..${path.sep}`) || path.isAbsolute(scope)) return undefined

  const baseline = path.resolve(main, scope)
  if (baseline === path.resolve(dir)) return undefined
  return baseline
})

function failed(err: unknown): z.infer<typeof IndexingStatus> {
  const base = IndexingModelError.isInstance(err)
    ? `Invalid indexing.model "${err.data.model}"`
    : err instanceof Error
      ? err.message
      : String(err)
  const text = base.startsWith("Failed to initialize:") ? base : `Failed to initialize: ${base}`

  return {
    state: "Error",
    message: text,
    processedFiles: 0,
    totalFiles: 0,
    percent: 0,
  }
}

function pending(): z.infer<typeof IndexingStatus> {
  return {
    state: "In Progress",
    message: "Indexing is initializing.",
    processedFiles: 0,
    totalFiles: 0,
    percent: 0,
  }
}

function kiloAuth(): KiloIndexingAuth {
  return { managed: true }
}

function enrichKilo(input: IndexingConfigInput, auth: KiloIndexingAuth) {
  if (input.embedderProvider !== "kilo") return input
  if (auth.managed) return { ...input, kiloApiKey: undefined, kiloBaseUrl: undefined, kiloOrganizationId: undefined }
  return input
}

function embedding(input: IndexingConfigInput) {
  if (input.embedderProvider === "kilo") {
    const url = resolveKiloGatewayBaseUrl({ baseURL: input.kiloBaseUrl, token: input.kiloApiKey })
    return ManagedInference.kilo(input.kiloApiKey, input.kiloOrganizationId, URL.parse(url))
  }
  if (input.embedderProvider === "ollama")
    return {
      local: ManagedInference.endpointCredential(input.ollamaBaseUrl ? URL.parse(input.ollamaBaseUrl) : undefined),
    }
  if (input.embedderProvider === "openai-compatible")
    return {
      local:
        !!input.openAiCompatibleApiKey?.trim() ||
        ManagedInference.endpointCredential(
          input.openAiCompatibleBaseUrl ? URL.parse(input.openAiCompatibleBaseUrl) : undefined,
        ),
    }
  return { local: true }
}

async function model(input: IndexingConfigInput, managedBaseURL?: string, signal?: AbortSignal) {
  if (input.embedderProvider !== "kilo" || !input.enabled) return input

  const catalog = await fetchKiloEmbeddingModelCatalog(
    managedBaseURL
      ? {
          managedBaseURL,
          signal,
          attempts: 1,
          onError(issue) {
            const status = issue.status
            const retry = status === undefined || status === 408 || status === 425 || status === 429 || status >= 500
            throw new EmbeddingProblem(issue.message, retry ? retrySeconds(issue.retryAfter) : undefined)
          },
        }
      : { baseURL: input.kiloBaseUrl, token: input.kiloApiKey },
  )

  if (input.modelId) {
    const id = catalog.aliases[input.modelId] ?? input.modelId
    const chosen = catalog.models.find((item) => item.id === id)
    if (catalog.models.length > 0 && !chosen) {
      throw new IndexingModelError({ model: input.modelId })
    }
    if (chosen) {
      return {
        ...input,
        modelId: chosen.id,
        modelDimension: chosen.dimension,
        searchMinScore: input.searchMinScore ?? chosen.scoreThreshold,
      }
    }
  }

  const fallback = catalog.aliases[catalog.defaultModel] ?? catalog.defaultModel
  const found = catalog.models.find((item) => item.id === fallback)
  if (!found) {
    if (input.modelId || input.modelDimension) {
      log.warn("ignoring unsupported Kilo embedding model configuration", { model: input.modelId })
    }
    return { ...input, modelId: undefined, modelDimension: undefined }
  }

  return {
    ...input,
    modelId: found.id,
    modelDimension: found.dimension,
    searchMinScore: input.searchMinScore ?? found.scoreThreshold,
  }
}

function trackTelemetry(event: IndexingTelemetryEvent, permit: TelemetryScope): void {
  if (event.type === "started") {
    Telemetry.trackIndexingStarted(
      {
        trigger: event.trigger,
        source: event.source,
        mode: event.mode,
        provider: event.provider,
        vectorStore: event.vectorStore,
        modelId: event.modelId,
      },
      permit,
    )
    return
  }

  if (event.type === "completed") {
    Telemetry.trackIndexingCompleted(
      {
        trigger: event.trigger,
        source: event.source,
        mode: event.mode,
        provider: event.provider,
        vectorStore: event.vectorStore,
        modelId: event.modelId,
        filesIndexed: event.filesIndexed,
        filesDiscovered: event.filesDiscovered,
        totalBlocks: event.totalBlocks,
        batchErrors: event.batchErrors,
      },
      permit,
    )
    return
  }

  if (event.type === "file_count") {
    Telemetry.trackIndexingFileCount(
      {
        source: event.source,
        mode: event.mode,
        provider: event.provider,
        vectorStore: event.vectorStore,
        modelId: event.modelId,
        discovered: event.discovered,
        candidate: event.candidate,
      },
      permit,
    )
    return
  }

  if (event.type === "batch_retry") {
    Telemetry.trackIndexingBatchRetry(
      {
        source: event.source,
        mode: event.mode,
        provider: event.provider,
        vectorStore: event.vectorStore,
        modelId: event.modelId,
        attempt: event.attempt,
        maxRetries: event.maxRetries,
        batchSize: event.batchSize,
        error: event.error,
      },
      permit,
    )
    return
  }

  Telemetry.trackIndexingError(
    {
      source: event.source,
      trigger: event.trigger,
      mode: event.mode,
      provider: event.provider,
      vectorStore: event.vectorStore,
      modelId: event.modelId,
      location: event.location,
      error: event.error,
      retryCount: event.retryCount,
      maxRetries: event.maxRetries,
    },
    permit,
  )
}

function extractOpenRouterProviderSort(cfg?: Config.Info, globalCfg?: Config.Info): OpenRouterProviderSort | undefined {
  const raw =
    (cfg?.provider?.openrouter?.options?.provider as Record<string, unknown> | null | undefined)?.sort ??
    (globalCfg?.provider?.openrouter?.options?.provider as Record<string, unknown> | null | undefined)?.sort
  if (raw === "price" || raw === "throughput" || raw === "latency") return raw
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const by = obj.by === "price" || obj.by === "throughput" || obj.by === "latency" ? obj.by : undefined
    const partition = obj.partition === "model" || obj.partition === "none" ? obj.partition : undefined
    if (by || partition) return { ...(by ? { by } : {}), ...(partition ? { partition } : {}) }
  }
  return undefined
}

export namespace KiloIndexing {
  export const Status = IndexingStatus
  export type Status = z.infer<typeof Status>

  export function input(config?: IndexingConfig, global?: IndexingConfig) {
    return toIndexingConfigInput({
      ...config,
      enabled: config?.enabled ?? global?.enabled ?? false,
    })
  }

  type Entry = {
    engine?: IndexingWorker.Driver
    initialized?: boolean
    current(): Status
    warnings(): IndexingWarning[]
    scope(workspace: WorkspaceV2.ID | undefined): void
    publish(): Promise<void>
    rescan?(): Promise<Status>
    dispose(): Promise<void>
  }

  type EmbeddingProfile = {
    provider: EmbedderProvider
    modelId: string
    dimension: number
  }

  async function pathExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath)
      return true
    } catch {
      return false
    }
  }

  function cacheMatchesProfile(
    item: Cache,
    profile?: { provider: EmbedderProvider; modelId?: string; dimension?: number },
  ): boolean {
    if (!profile || !item.profile) return true
    if (item.profile.provider !== profile.provider) return false
    if (profile.modelId && item.profile.modelId && item.profile.modelId !== profile.modelId) return false
    if (profile.dimension && item.profile.dimension && item.profile.dimension !== profile.dimension) return false
    return true
  }

  type UnitSpec = {
    key: string
    workspaceDir: string
    unitDir: string
    relPath: string
    ancestorRoot?: string
    baseline?: string
    isDefault: boolean
    isDefaultConfig: boolean
    watcherMode: IndexingWatcherMode
    sessionOverride: SessionIndexingOverride | null
    openRouterProviderSort?: OpenRouterProviderSort
    profile?: EmbeddingProfile
    fingerprint: string
  }

  type Cache = {
    key: string
    workspaceDir: string
    unitDir: string
    relPath: string
    ancestorRoot?: string
    baseline?: string
    isDefault: boolean
    isDefaultConfig: boolean
    watcherMode: IndexingWatcherMode
    sessionOverride: SessionIndexingOverride | null
    openRouterProviderSort?: OpenRouterProviderSort
    profile?: EmbeddingProfile
    lastUsedAt: number
    instance: InstanceContext
    fingerprint?: string
    promise: Promise<Entry>
    ready: Promise<Entry>
    resolve(entry: Entry): void
    reject(err: unknown): void
    entry?: Entry
    slicing?: Promise<unknown>
    disposed?: boolean
    controller: AbortController
    retryTimer?: ReturnType<typeof setTimeout>
    managed?: {
      revision?: string
      attempt: number
      problem?: EmbeddingProblem
      retryAt?: number
      timer?: ReturnType<typeof setTimeout>
    }
  }

  export const Event = IndexingEvent
  export const Warning = IndexingWarningEvent

  const MAX_ACTIVE_OVERRIDE_UNITS = 6
  const IDLE_EVICT_MS = 30 * 60_000
  const EVICT_SWEEP_MS = 60_000
  const DEFAULT_SEARCH_LIMIT = DEFAULT_MAX_SEARCH_RESULTS

  // Pooled registry keyed by canonical storage key = zeroID(unitDir, root, storageIdentity)
  // so tabs targeting the same on-disk store NEVER spawn concurrent workers against the same LanceDB directory.
  const units = new Map<string, Cache>()
  // Maps workspaceDir -> active unitKeys associated with that workspace.
  const workspaceUnits = new Map<string, Set<string>>()
  // Tracks watcherMode demanded by each active session scope per unitKey (live wins if any tab wants live).
  const unitWatcherDemands = new Map<string, Map<string, IndexingWatcherMode>>()
  // When each session scope (tab) last asked for its units. A tab that keeps asking keeps its units alive.
  const scopeLastSeen = new Map<string, number>()
  // Tracks which unitKeys each session scope currently references so old demands are pruned on scope change.
  const sessionUnitKeys = new Map<string, Set<string>>()
  // Fast lookup for the default whole-workspace/default-config unit key per workspaceDir.
  const defaultUnitKey = new Map<string, string>()
  const projects = new Map<string, string>()

  function linkUnit(workspaceDir: string, key: string) {
    let set = workspaceUnits.get(workspaceDir)
    if (!set) {
      set = new Set()
      workspaceUnits.set(workspaceDir, set)
    }
    set.add(key)
  }

  function unlinkUnit(workspaceDir: string, key: string) {
    const set = workspaceUnits.get(workspaceDir)
    if (set) {
      set.delete(key)
      if (set.size === 0) workspaceUnits.delete(workspaceDir)
    }
    if (defaultUnitKey.get(workspaceDir) === key) defaultUnitKey.delete(workspaceDir)
    unitWatcherDemands.delete(key)
    for (const [scopeKey, keys] of sessionUnitKeys.entries()) {
      keys.delete(key)
      if (keys.size === 0) sessionUnitKeys.delete(scopeKey)
    }
  }

  function clearWorkspaceScopes(workspaceDir: string) {
    const prefix = `${workspaceDir}\0`
    for (const scopeKey of [...sessionUnitKeys.keys()]) {
      if (!scopeKey.startsWith(prefix)) continue
      const keys = sessionUnitKeys.get(scopeKey)
      sessionUnitKeys.delete(scopeKey)
      scopeLastSeen.delete(scopeKey)
      if (!keys) continue
      for (const key of keys) {
        const demands = unitWatcherDemands.get(key)
        if (!demands) continue
        demands.delete(scopeKey)
        if (demands.size === 0) unitWatcherDemands.delete(key)
      }
    }
  }

  function recordSessionWatcherDemands(
    scopeKey: string,
    keepKeys: ReadonlySet<string>,
    demandedMode: IndexingWatcherMode,
  ) {
    scopeLastSeen.set(scopeKey, Date.now())
    const previous = sessionUnitKeys.get(scopeKey)
    if (previous) {
      for (const oldKey of previous) {
        if (keepKeys.has(oldKey)) continue
        const demands = unitWatcherDemands.get(oldKey)
        if (!demands) continue
        demands.delete(scopeKey)
        if (demands.size === 0) unitWatcherDemands.delete(oldKey)
      }
    }
    sessionUnitKeys.set(scopeKey, new Set(keepKeys))
    for (const key of keepKeys) {
      let demands = unitWatcherDemands.get(key)
      if (!demands) {
        demands = new Map()
        unitWatcherDemands.set(key, demands)
      }
      demands.set(scopeKey, demandedMode)
    }
  }

  function resolveUnitWatcherMode(key: string, fallback: IndexingWatcherMode): IndexingWatcherMode {
    const demands = unitWatcherDemands.get(key)
    if (!demands || demands.size === 0) return fallback
    for (const mode of demands.values()) {
      if (mode === "live") return "live"
    }
    return "manual"
  }

  function applySessionOverride(base: IndexingConfig, override: SessionIndexingOverride | null): IndexingConfig {
    if (!override) return base
    const next: IndexingConfig = { ...base }
    if (override.enabled !== undefined && override.enabled !== null) {
      next.enabled = override.enabled
    }
    if (override.provider !== undefined && override.provider !== null) {
      const providerChanged = override.provider !== base.provider
      next.provider = override.provider
      if (providerChanged) {
        if (override.model === undefined) next.model = null
        if (override.dimension === undefined) next.dimension = null
      }
    }
    if (override.model === null) {
      next.model = null
    } else if (override.model !== undefined) {
      next.model = override.model
    }
    if (override.dimension === null) {
      next.dimension = null
    } else if (override.dimension !== undefined) {
      next.dimension = override.dimension
    }
    if (override.includePaths !== undefined && override.includePaths !== null) {
      next.includePaths = override.includePaths.length > 0 ? override.includePaths : null
    }
    if (override.watcherMode === null) {
      delete next.watcherMode
    } else if (override.watcherMode !== undefined) {
      next.watcherMode = override.watcherMode
    }
    if (override.vectorStore === null) {
      delete next.vectorStore
    } else if (override.vectorStore !== undefined) {
      next.vectorStore = override.vectorStore
    }
    if (override.openrouterSpecificProvider === null) {
      if (next.openrouter) next.openrouter = { ...next.openrouter, specificProvider: undefined }
    } else if (override.openrouterSpecificProvider !== undefined) {
      next.openrouter = { ...next.openrouter, specificProvider: override.openrouterSpecificProvider }
    }
    if (override.fileExtensions === null) {
      delete next.fileExtensions
    } else if (override.fileExtensions !== undefined) {
      next.fileExtensions = override.fileExtensions.length > 0 ? override.fileExtensions : undefined
    }
    if (override.searchMinScore === null) {
      delete next.searchMinScore
    } else if (override.searchMinScore !== undefined) {
      next.searchMinScore = override.searchMinScore
    }
    if (override.searchMaxResults === null) {
      delete next.searchMaxResults
    } else if (override.searchMaxResults !== undefined) {
      next.searchMaxResults = override.searchMaxResults
    }
    if (override.embeddingBatchSize === null) {
      delete next.embeddingBatchSize
    } else if (override.embeddingBatchSize !== undefined) {
      next.embeddingBatchSize = override.embeddingBatchSize
    }
    if (override.scannerMaxBatchRetries === null) {
      delete next.scannerMaxBatchRetries
    } else if (override.scannerMaxBatchRetries !== undefined) {
      next.scannerMaxBatchRetries = override.scannerMaxBatchRetries
    }
    if (override.scannerBatchConcurrency === null) {
      delete next.scannerBatchConcurrency
    } else if (override.scannerBatchConcurrency !== undefined) {
      next.scannerBatchConcurrency = override.scannerBatchConcurrency
    }
    if (override.watcherDebounceMs === null) {
      delete next.watcherDebounceMs
    } else if (override.watcherDebounceMs !== undefined) {
      next.watcherDebounceMs = override.watcherDebounceMs
    }
    return next
  }

  function providerFingerprint(resolved: IndexingConfigInput, managed: boolean) {
    switch (resolved.embedderProvider) {
      case "kilo":
        return managed
          ? { managed: true, revision: accountRevision() ?? "" }
          : {
              managed: false,
              apiKey: resolved.kiloApiKey ?? "",
              baseUrl: resolved.kiloBaseUrl ?? "",
              organizationId: resolved.kiloOrganizationId ?? "",
            }
      case "openai":
        return { apiKey: resolved.openAiKey ?? "" }
      case "ollama":
        return { baseUrl: resolved.ollamaBaseUrl ?? "" }
      case "openai-compatible":
        return {
          baseUrl: resolved.openAiCompatibleBaseUrl ?? "",
          apiKey: resolved.openAiCompatibleApiKey ?? "",
        }
      case "gemini":
        return { apiKey: resolved.geminiApiKey ?? "" }
      case "mistral":
        return { apiKey: resolved.mistralApiKey ?? "" }
      case "vercel-ai-gateway":
        return { apiKey: resolved.vercelAiGatewayApiKey ?? "" }
      case "bedrock":
        return { region: resolved.bedrockRegion ?? "", profile: resolved.bedrockProfile ?? "" }
      case "openrouter":
        return {
          apiKey: resolved.openRouterApiKey ?? "",
          specificProvider: resolved.openRouterSpecificProvider ?? "",
        }
      case "voyage":
        return { apiKey: resolved.voyageApiKey ?? "" }
    }
  }

  type IdentityInput = {
    unitDir: string
    ancestorRoot?: string
    disabledEnv: boolean
    platform: string
    consented: boolean
    hasPlugin: boolean
    baseline?: string
    resolved: IndexingConfigInput
    managed: boolean
  }

  function storageIdentityFields(input: IdentityInput) {
    const r = input.resolved
    return {
      unitDir: input.unitDir,
      ancestorRoot: input.ancestorRoot ?? "",
      disabledEnv: input.disabledEnv,
      platform: input.platform,
      consented: input.consented,
      hasPlugin: input.hasPlugin,
      baseline: input.baseline ?? "",
      enabled: r.enabled,
      embedderProvider: r.embedderProvider,
      modelId: r.modelId ?? "",
      modelDimension: r.modelDimension ?? null,
      vectorStoreProvider: r.vectorStoreProvider ?? "",
      lancedbDir: r.lancedbVectorStoreDirectory ?? "",
      qdrantUrl: r.qdrantUrl ?? "",
      qdrantApiKey: r.qdrantApiKey ?? "",
      fileExtensions: r.fileExtensions ?? [],
      providerAuth: providerFingerprint(r, input.managed),
    }
  }

  function computeStorageIdentity(input: IdentityInput) {
    return JSON.stringify(storageIdentityFields(input))
  }

  function computeFingerprint(input: IdentityInput) {
    const r = input.resolved
    return JSON.stringify({
      ...storageIdentityFields(input),
      watcherDebounceMs: r.watcherDebounceMs ?? null,
      watcherMode: r.watcherMode ?? "live",
      searchMinScore: r.searchMinScore ?? null,
      searchMaxResults: r.searchMaxResults ?? null,
      embeddingBatchSize: r.embeddingBatchSize ?? null,
      scannerMaxBatchRetries: r.scannerMaxBatchRetries ?? null,
      scannerBatchConcurrency: r.scannerBatchConcurrency ?? null,
      openRouterProviderSort: r.openRouterProviderSort ?? null,
    })
  }

  async function resolveEffectiveConfig(
    instance: InstanceContext,
    sessionOverride: SessionIndexingOverride | null = null,
    unitDir = instance.directory,
    ancestorRoot?: string,
    unitBaseline?: string,
    sessionID?: string,
    openRouterSortOverride?: OpenRouterProviderSort,
    readOnly = false,
  ) {
    const dir = instance.directory
    const disabledEnv = process.env["KILO_DISABLE_CODEBASE_INDEXING"] === "vscode-no-workspace"
    const platform = process.env["KILO_PLATFORM"] ?? ""
    const startup = await AppRuntime.runPromise(
      Effect.gen(function* () {
        const baseline = unitBaseline === undefined ? yield* baselineDirectory(dir) : unitBaseline
        const rawCfg = yield* Config.Service.use((svc) => svc.get())
        const tabCfg = sessionID ? yield* resolveSessionTabConfig(sessionID) : null
        const cfg = mergeSessionTabConfig(rawCfg, tabCfg)
        const globalConfig = yield* Config.Service.use((svc) => svc.getGlobal())
        return { baseline, cfg, globalConfig }
      }).pipe(Effect.provideService(InstanceRef, instance)),
    )
    const project = (await AppRuntime.runPromise(primaryWorktree(dir))) ?? dir
    const explicitTabEnable = sessionOverride?.enabled === true
    const explicitTabDisable = sessionOverride?.enabled === false
    // Read-only HTTP GET requests must never bypass VS Code project consent.
    const consented =
      platform === "vscode" ? (!readOnly && explicitTabEnable ? true : consent.get(project) === true) : true
    const hasPlugin = hasIndexingPlugin(startup.cfg.plugin)
    const auth = kiloAuth()
    const global = startup.globalConfig.indexing
    const baseMerged = applySessionOverride({ ...global, ...startup.cfg.indexing }, sessionOverride)
    const merged = indexingWithKiloDefault(baseMerged, auth) ?? {}
    const effectiveEnabled = explicitTabDisable
      ? false
      : explicitTabEnable
        ? true
        : platform === "vscode"
          ? merged.enabled !== false
          : merged.enabled
    const indexingConfig = input({ ...merged, enabled: effectiveEnabled }, global)
    const inheritedSort =
      indexingConfig.embedderProvider === "openrouter" && !indexingConfig.openRouterSpecificProvider
        ? (openRouterSortOverride ?? extractOpenRouterProviderSort(startup.cfg, startup.globalConfig) ?? "throughput")
        : undefined
    const resolved = enrichKilo(
      inheritedSort ? { ...indexingConfig, openRouterProviderSort: inheritedSort } : indexingConfig,
      auth,
    )
    const managed = Boolean(resolved.enabled && auth.managed && resolved.embedderProvider === "kilo")
    const effectiveBaseline = unitBaseline !== undefined ? unitBaseline || undefined : startup.baseline
    const fingerprint = computeFingerprint({
      unitDir,
      ancestorRoot,
      disabledEnv,
      platform,
      consented,
      hasPlugin,
      baseline: effectiveBaseline,
      resolved,
      managed,
    })
    return {
      baseline: effectiveBaseline,
      cfg: startup.cfg,
      project,
      consented,
      hasPlugin,
      auth,
      resolved,
      managed,
      fingerprint,
    }
  }

  function resolveSubfolderUnits(workspaceDir: string, includePaths: string[] | undefined, baseline?: string) {
    const normalized = normalizeIncludePaths(includePaths)
    if (!normalized || normalized.length === 0) {
      return {
        units: [{ relPath: "", unitDir: workspaceDir, ancestorRoot: undefined as string | undefined, baseline }],
        missing: [] as string[],
      }
    }

    const resolvedUnits: Array<{ relPath: string; unitDir: string; ancestorRoot?: string; baseline?: string }> = []
    const missingPaths: string[] = []
    const rootResolved = path.resolve(workspaceDir)
    let realRoot: string
    try {
      realRoot = realpathSync(rootResolved)
    } catch {
      realRoot = rootResolved
    }

    for (const rel of normalized) {
      const candidate = path.resolve(rootResolved, rel)
      const check = path.relative(rootResolved, candidate)
      if (!check || check === "." || check === ".." || check.startsWith(`..${path.sep}`) || path.isAbsolute(check)) {
        missingPaths.push(rel)
        continue
      }
      try {
        const linkStat = lstatSync(candidate)
        if (linkStat.isSymbolicLink()) {
          missingPaths.push(rel)
          continue
        }
        const realCandidate = realpathSync(candidate)
        const realCheck = path.relative(realRoot, realCandidate)
        if (
          !realCheck ||
          realCheck === "." ||
          realCheck === ".." ||
          realCheck.startsWith(`..${path.sep}`) ||
          path.isAbsolute(realCheck)
        ) {
          missingPaths.push(rel)
          continue
        }
        if (!statSync(realCandidate).isDirectory()) {
          missingPaths.push(rel)
          continue
        }
      } catch {
        missingPaths.push(rel)
        continue
      }
      let unitBaseline: string | undefined
      if (baseline) {
        const baseCandidate = path.resolve(baseline, rel)
        if (existsSync(baseCandidate)) unitBaseline = baseCandidate
      }
      resolvedUnits.push({
        relPath: rel,
        unitDir: candidate,
        ancestorRoot: rootResolved,
        baseline: unitBaseline,
      })
    }

    return { units: resolvedUnits, missing: missingPaths }
  }

  function mapPrefixToUnit(
    directoryPrefix: string | undefined,
    unitRelPath: string,
  ): { match: boolean; prefix?: string } {
    if (!unitRelPath) return { match: true, prefix: directoryPrefix }
    if (!directoryPrefix) return { match: true, prefix: undefined }
    const norm = directoryPrefix
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "")
    if (!norm || norm === ".") return { match: true, prefix: undefined }
    if (norm === unitRelPath) return { match: true, prefix: undefined }
    if (norm.startsWith(`${unitRelPath}/`)) return { match: true, prefix: norm.slice(unitRelPath.length + 1) }
    if (unitRelPath.startsWith(`${norm}/`)) return { match: true, prefix: undefined }
    return { match: false }
  }

  function aggregateStatuses(statuses: Status[], folderCount: number): Status {
    if (statuses.length === 0) return disabledIndexingStatus()
    if (statuses.length === 1) return statuses[0]!

    const processedFiles = statuses.reduce((sum, s) => sum + s.processedFiles, 0)
    const totalFiles = statuses.reduce((sum, s) => sum + s.totalFiles, 0)
    const allComplete = statuses.every((s) => s.state === "Complete")
    const allDisabled = statuses.every((s) => s.state === "Disabled")
    const anyInProgress = statuses.some((s) => s.state === "In Progress")
    const firstError = statuses.find((s) => s.state === "Error")
    const percent =
      totalFiles > 0 ? Math.min(100, Math.round((processedFiles / totalFiles) * 100)) : allComplete ? 100 : 0

    if (anyInProgress) {
      return {
        state: "In Progress",
        message:
          totalFiles > 0
            ? `Indexing ${folderCount} folders (${processedFiles}/${totalFiles} files)...`
            : `Indexing ${folderCount} folders...`,
        processedFiles,
        totalFiles,
        percent,
      }
    }
    if (firstError) {
      return {
        state: "Error",
        message: firstError.message,
        processedFiles,
        totalFiles,
        percent,
      }
    }
    if (allComplete) {
      return {
        state: "Complete",
        message: `Indexed ${folderCount} folders.`,
        processedFiles,
        totalFiles,
        percent: 100,
      }
    }
    if (allDisabled) {
      return statuses[0]!
    }
    return {
      state: "Standby",
      message: `Standing by across ${folderCount} folders.`,
      processedFiles,
      totalFiles,
      percent,
    }
  }

  const inert = async (hit: Cache, current: () => Status): Promise<Entry> => {
    const publish = async () => {
      await Bus.publish(hit.instance, Event, {
        status: current(),
        ...(hit.isDefault ? {} : { targetKey: hit.key }),
      })
    }

    return {
      current,
      warnings: () => [],
      scope() {},
      publish,
      rescan: async () => {
        if (!hit.disposed && (current().state === "Error" || hit.retryTimer)) {
          return rebootUnit(hit, 0)
        }
        return current()
      },
      async dispose() {},
    }
  }

  function track(hit: Cache, entry: Entry) {
    if (!hit.entry) hit.resolve(entry)
    hit.entry = entry
    if (hit.disposed) void entry.dispose()
    return entry
  }

  function rememberProblem(managed: NonNullable<Cache["managed"]>, problem: EmbeddingProblem) {
    const seconds = problem.retryAfterSeconds
    const retryAt =
      seconds === undefined
        ? undefined
        : performance.now() + Math.max(seconds * 1_000, Math.min(30_000, 1_000 * 2 ** managed.attempt))
    if (managed.problem && (managed.retryAt ?? Infinity) >= (retryAt ?? Infinity)) return false
    managed.problem = problem
    managed.retryAt = retryAt
    return true
  }

  const boot = async (hit: Cache, attempt: number, baselineOverride?: string): Promise<Entry> => {
    const instance = hit.instance
    const rev = OptionalTelemetry.revision()
    const permit =
      rev === undefined
        ? Promise.resolve(null)
        : AppRuntime.runPromise(
            Effect.gen(function* () {
              const auth = yield* Auth.Service
              const cfg = yield* Config.Service
              return yield* OptionalTelemetry.account(auth, cfg, rev)
            }).pipe(Effect.provideService(InstanceRef, hit.instance)),
          ).catch(() => null)
    const dir = hit.unitDir
    if (process.env["KILO_DISABLE_CODEBASE_INDEXING"] === "vscode-no-workspace") {
      return track(hit, await inert(hit, () => noWorkspace()))
    }
    try {
      if (!allowed(realpathSync.native(dir))) return track(hit, await inert(hit, () => unsafeRoot()))
    } catch (err) {
      log.warn("indexing directory resolution failed", { err, workspacePath: dir })
      if (isTransientFsError(err) && attempt < TRANSIENT_INIT_RETRY_MAX_ATTEMPTS) {
        const retrying: Status = {
          state: "In Progress",
          message: "Temporary filesystem I/O error while initializing; retrying...",
          processedFiles: 0,
          totalFiles: 0,
          percent: 0,
        }
        const entry = track(hit, await inert(hit, () => retrying))
        scheduleTransientInitRetry(hit, attempt, err)
        return entry
      }
      return track(hit, await inert(hit, () => failed(err)))
    }
    const effective = await resolveEffectiveConfig(
      hit.instance,
      hit.sessionOverride,
      hit.unitDir,
      hit.ancestorRoot,
      baselineOverride !== undefined
        ? baselineOverride
        : hit.baseline !== undefined
          ? hit.baseline
          : hit.relPath
            ? ""
            : undefined,
      undefined,
      hit.openRouterProviderSort,
    )
    hit.fingerprint = effective.fingerprint
    const { baseline, project, consented, hasPlugin, resolved, managed } = effective
    projects.set(hit.workspaceDir, project)
    if (!resolved.enabled) {
      return track(hit, await inert(hit, () => disabledIndexingStatus()))
    }
    if (process.env["KILO_PLATFORM"] === "vscode" && !consented) {
      return track(hit, await inert(hit, () => noConsent()))
    }
    if (!hasPlugin) {
      return track(hit, await inert(hit, () => missing()))
    }

    log.info("initializing project indexing", { workspacePath: dir, baselineDirectory: baseline, unitKey: hit.key })
    const root = path.join(Global.Path.state, "indexing")
    const managedBaseURL = managed ? gatewayBase() : undefined
    const authorize = async () => {
      await AppRuntime.runPromise(
        Effect.gen(function* () {
          const auth = yield* Auth.Service
          const config = yield* Config.Service
          const credential = managedBaseURL ? ManagedInference.gateway(undefined, undefined, true) : embedding(resolved)
          yield* ManagedInference.check(auth, config)({ credential })
        }).pipe(Effect.provideService(InstanceRef, hit.instance)),
      )
    }
    let cfgInput: IndexingConfigInput
    let transport: IndexingWorker.Transport = { beforeEmbedding: authorize }
    const lifetime = hit.controller.signal
    let catalogDeadline: AbortSignal | undefined
    try {
      if (managedBaseURL) {
        const managedState: NonNullable<Cache["managed"]> = { revision: accountRevision(), attempt }
        hit.managed = managedState
        const account = await readIndexingAccount()
        if ("problem" in account) {
          const { problem } = account
          rememberProblem(managedState, problem)
          return track(
            hit,
            await inert(hit, () => (account.disabled ? disabledIndexingStatus(problem.message) : failed(problem))),
          )
        }
        const endpoint = managedBaseURL.replace(/\/$/, "") + "/embeddings"
        const capture = (err: unknown) => {
          const problem = accountProblem(err)
          if (!lifetime.aborted && rememberProblem(managedState, problem)) status(failed(problem))
          return problem
        }
        const checkCurrent = () => {
          lifetime.throwIfAborted()
          const revision = accountRevision()
          if (revision === undefined) throw capture(new AccountError("", "store_unavailable"))
          if (revision !== managedState.revision) throw capture(new EmbeddingProblem(reconnect))
          if (managedState.problem) throw managedState.problem
        }
        transport = {
          checkCurrent,
          async managed(body, worker, validationTimeoutMs) {
            checkCurrent()
            const request = AbortSignal.any(
              validationTimeoutMs === undefined
                ? [lifetime, worker]
                : [lifetime, worker, AbortSignal.timeout(validationTimeoutMs)],
            )
            const preparation = AbortSignal.any([request, AbortSignal.timeout(EMBEDDING_PREPARATION_TIMEOUT_MS)])
            let receiving = request
            try {
              preparation.throwIfAborted()
              await waitForAccount(authorize(), preparation)
              preparation.throwIfAborted()
              const response = await serveAccount.gateway(
                account.version,
                endpoint,
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json", [HEADER_FEATURE]: KILO_INDEXING_FEATURE },
                  body,
                  signal: preparation,
                },
                () => {
                  checkCurrent()
                  receiving = AbortSignal.any([request, AbortSignal.timeout(EMBEDDING_REQUEST_TIMEOUT_MS)])
                  return receiving
                },
              )
              if (!response.ok && response.status !== 400 && response.status !== 422) {
                void response.body?.cancel().catch(() => {})
                if (response.status === 401 || response.status === 403) throw new EmbeddingProblem(reconnect)
                if (
                  response.status === 408 ||
                  response.status === 425 ||
                  response.status === 429 ||
                  response.status >= 500
                ) {
                  throw new EmbeddingProblem(
                    "Kilo embeddings are temporarily unavailable. Codebase indexing will retry.",
                    retrySeconds(response.headers.get("Retry-After") ?? undefined),
                  )
                }
                throw new EmbeddingProblem(
                  "Kilo refused the embedding request. Check your account and indexing settings.",
                )
              }
              const data = response.body === null ? null : await response.arrayBuffer()
              receiving.throwIfAborted()
              return { status: response.status, body: data }
            } catch (err) {
              worker.throwIfAborted()
              throw capture(err)
            }
          },
        }
        catalogDeadline = AbortSignal.timeout(CATALOG_TIMEOUT_MS)
      } else if (resolved.enabled && resolved.embedderProvider === "kilo") {
        await authorize()
      }
      cfgInput = await model(
        resolved,
        managedBaseURL,
        catalogDeadline ? AbortSignal.any([lifetime, catalogDeadline]) : undefined,
      )
    } catch (err) {
      if (!lifetime.aborted && catalogDeadline?.aborted) {
        err = new EmbeddingProblem("Loading Kilo embedding models timed out. Codebase indexing will retry.", 1)
      }
      if (hit.managed && err instanceof EmbeddingProblem) rememberProblem(hit.managed, err)
      log.warn("indexing model resolution failed", { err })
      return track(hit, await inert(hit, () => failed(err)))
    }
    const workspaces = new Set<WorkspaceV2.ID | undefined>([WorkspaceContext.workspaceID])
    const box = { status: pending() }
    const warnings = new Map<string, IndexingWarning>()
    const delivery = {
      last: undefined as Status | undefined,
      task: Promise.resolve(),
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
      time: 0,
    }
    const current = () => box.status
    let disposed = false

    const same = (left: Status | undefined, right: Status) =>
      left?.state === right.state &&
      left.message === right.message &&
      left.processedFiles === right.processedFiles &&
      left.totalFiles === right.totalFiles &&
      left.percent === right.percent
    const report = (next = current()) => {
      delivery.task = delivery.task
        .then(async () => {
          if (disposed || same(delivery.last, next)) return
          await Bus.publish(hit.instance, Event, {
            status: next,
            ...(hit.isDefault ? {} : { targetKey: hit.key }),
          })
          delivery.last = next
        })
        .catch((err) => {
          log.error("failed to publish indexing status", { err })
        })
      return delivery.task
    }
    const clear = () => {
      if (!delivery.timer) return
      clearTimeout(delivery.timer)
      delivery.timer = undefined
    }
    const status = Instance.bind((next: Status) => {
      if (disposed) return
      const previous = current()
      box.status = next
      if (same(previous, next)) return
      const immediate = previous.state !== next.state || next.state !== "In Progress"
      if (immediate) {
        clear()
        delivery.time = Date.now()
        void report(next)
        return
      }
      if (delivery.timer) return
      const delay = Math.max(0, 250 - (Date.now() - delivery.time))
      if (delay === 0) {
        delivery.time = Date.now()
        void report(next)
        return
      }
      delivery.timer = setTimeout(
        Instance.bind(() => {
          delivery.timer = undefined
          delivery.time = Date.now()
          void report()
        }),
        delay,
      )
    })
    const telemetry = Instance.bind((event: IndexingTelemetryEvent) => {
      if (disposed) return
      void permit
        .then((scope) => {
          if (!disposed && scope?.current()) trackTelemetry(event, scope)
        })
        .catch((err) => log.warn("indexing telemetry failed", { err }))
    })
    const warning = (item: IndexingWarning) => {
      if (disposed) return
      const key = indexingWarningKey(item)
      if (warnings.has(key)) return
      warnings.set(key, item)
      void Promise.all(
        [...workspaces].map((workspaceID) =>
          WorkspaceContext.provide({
            workspaceID,
            fn: () => Bus.publish(hit.instance, Warning, item),
          }),
        ),
      ).catch((err) => {
        log.error("failed to publish indexing warning", { err, workspacePath: dir })
      })
    }
    const output = Instance.bind((event: Parameters<IndexingWorker.Hooks["log"]>[0]) => {
      if (disposed) return
      log[event.level](event.message, { source: "worker", workspacePath: dir })
    })
    const base: Entry = {
      current,
      warnings: () => [...warnings.values()],
      scope: (workspaceID) => workspaces.add(workspaceID),
      publish: () => report(),
      async rescan() {
        if (disposed) return current()
        if (base.engine?.rescan) {
          const next = await base.engine.rescan()
          if (!hit.managed?.problem) status(next)
          return next
        }
        if (current().state === "Error" || hit.retryTimer) {
          return rebootUnit(hit, 0)
        }
        return current()
      },
      async dispose() {
        if (disposed) return
        disposed = true
        clear()
        base.initialized = false
        await base.engine?.dispose().catch((err) => {
          log.warn("failed to dispose project indexing worker", { err, workspacePath: dir })
        })
      },
    }
    const failure = Instance.bind((err: unknown) => {
      if (disposed) return
      base.initialized = false
      log.error("project indexing worker failed", { err, workspacePath: dir })
      status(failed(err))
    })
    track(hit, base)
    await report()

    if (hit.disposed) return base

    if (!cfgInput.enabled) {
      box.status = disabledIndexingStatus()
      await report()
      return base
    }

    const err = await LanceDBRuntime.ensure(cfgInput.vectorStoreProvider)
      .then(async () => {
        if (hit.disposed) return
        // Auto-slice subfolder unit locally from an existing matching-profile ancestor/whole-workspace DB
        // so activating a scoped project index never re-embeds files already scanned in a broader DB.
        if (hit.relPath && (cfgInput.vectorStoreProvider ?? "lancedb") === "lancedb") {
          const sliceProfile = resolveEmbeddingProfile(
            cfgInput.embedderProvider,
            cfgInput.modelId,
            cfgInput.modelDimension,
          )
          if (sliceProfile) {
            const lancedbDir = cfgInput.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
            const sliceTask = tryAutoSliceSubfolderDatabase({
              workspacePath: hit.workspaceDir,
              subfolder: hit.relPath,
              cacheDirectory: root,
              lancedbDirectory: lancedbDir,
              profile: sliceProfile,
              fileExtensions: cfgInput.fileExtensions,
            }).catch((sliceErr) => {
              log.warn("auto-slice check failed; falling back to normal scan", {
                err: sliceErr,
                subfolder: hit.relPath,
              })
              return null
            })
            hit.slicing = sliceTask
            const sliced = await sliceTask.finally(() => {
              if (hit.slicing === sliceTask) hit.slicing = undefined
            })
            if (sliced?.sliced) {
              log.info("auto-sliced subfolder unit from existing index before worker boot", {
                subfolder: hit.relPath,
                sourceId: sliced.sourceId,
                extractedFiles: sliced.extractedFiles,
                extractedChunks: sliced.extractedChunks,
              })
              status({
                state: "In Progress",
                message: `Auto-sliced ${sliced.extractedFiles.toLocaleString()} files from "${sliced.sourceName ?? "workspace"}" — verifying...`,
                processedFiles: sliced.extractedFiles,
                totalFiles: sliced.extractedFiles,
                percent: sliced.sourceComplete ? 99 : 0,
              })
            }
          }
        }
        if (hit.disposed) return
        const engine = IndexingWorker.create(
          dir,
          root,
          {
            status: (next) => {
              if (hit.managed?.problem) return
              if (next.state === "Complete" && hit.managed) hit.managed.attempt = 0
              status(next)
            },
            telemetry,
            warning,
            log: output,
            failure,
            transport,
          },
          hit.key,
        )
        base.engine = engine
        const initialized = await engine.init(cfgInput, baseline, hit.ancestorRoot)
        if (!hit.managed?.problem) box.status = initialized
        base.initialized = true
      })
      .then(
        () => undefined,
        (err) => err,
      )
    if (hit.disposed) return base

    if (err) {
      await base.engine?.dispose().catch((disposeErr) => {
        log.warn("failed to dispose failed project indexing worker", { err: disposeErr, workspacePath: dir })
      })
      base.engine = undefined
      if (isTransientFsError(err) && attempt < TRANSIENT_INIT_RETRY_MAX_ATTEMPTS) {
        const retrying: Status = {
          state: "In Progress",
          message: "Temporary filesystem I/O error while initializing; retrying...",
          processedFiles: 0,
          totalFiles: 0,
          percent: 0,
        }
        status(retrying)
        await report(retrying)
        scheduleTransientInitRetry(hit, attempt, err)
        return base
      }
      const next = failed(err)
      status(next)
      log.error("project indexing initialization failed", {
        err,
        workspacePath: dir,
      })
      await report(next)
      return base
    }

    log.info("project indexing initialized", {
      workspacePath: dir,
      state: current().state,
      unitKey: hit.key,
    })
    await report()

    return base
  }

  function specFromCache(hit: Cache): UnitSpec {
    return {
      key: hit.key,
      workspaceDir: hit.workspaceDir,
      unitDir: hit.unitDir,
      relPath: hit.relPath,
      ancestorRoot: hit.ancestorRoot,
      baseline: hit.baseline,
      isDefault: hit.isDefault,
      isDefaultConfig: hit.isDefaultConfig,
      watcherMode: hit.watcherMode,
      sessionOverride: hit.sessionOverride,
      openRouterProviderSort: hit.openRouterProviderSort,
      profile: hit.profile,
      fingerprint: hit.fingerprint ?? "",
    }
  }

  async function rebootUnit(hit: Cache, attempt = 0): Promise<Status> {
    if (hit.disposed || units.get(hit.key) !== hit) {
      const live = units.get(hit.key)
      return live?.entry?.current() ?? hit.entry?.current() ?? disabledIndexingStatus()
    }
    const replacement = startUnit(specFromCache(hit), hit.instance, attempt, retire(hit))
    const entry = await replacement.promise
    entry.scope(WorkspaceContext.workspaceID)
    await entry.publish()
    return entry.current()
  }

  function scheduleTransientInitRetry(hit: Cache, attempt: number, err: unknown) {
    if (hit.disposed || units.get(hit.key) !== hit) return
    const delay = TRANSIENT_INIT_RETRY_BASE_MS * 3 ** attempt
    log.warn("transient filesystem error during indexing init; scheduling retry", {
      err,
      workspacePath: hit.unitDir,
      attempt: attempt + 1,
      maxAttempts: TRANSIENT_INIT_RETRY_MAX_ATTEMPTS,
      delayMs: delay,
    })
    clearTimeout(hit.retryTimer)
    hit.retryTimer = setTimeout(
      Instance.bind(async () => {
        hit.retryTimer = undefined
        if (hit.disposed || units.get(hit.key) !== hit) return
        const replacement = startUnit(specFromCache(hit), hit.instance, attempt + 1, retire(hit))
        await replacement.promise
          .then((entry) => entry.publish())
          .catch((retryErr) => log.error("failed to retry project indexing initialization", { err: retryErr }))
      }),
      delay,
    )
    hit.retryTimer.unref?.()
  }

  async function retire(hit: Cache) {
    hit.disposed = true
    hit.controller.abort()
    clearTimeout(hit.managed?.timer)
    clearTimeout(hit.retryTimer)
    hit.retryTimer = undefined
    await hit.slicing?.catch(() => undefined)
    await hit.entry?.dispose()
  }

  /** True when a scope other than `except` asked for this unit recently enough to still need it. */
  function unitReferencedByFreshScope(key: string, now = Date.now(), except?: string): boolean {
    const demands = unitWatcherDemands.get(key)
    if (!demands) return false
    for (const scope of demands.keys()) {
      if (scope === except) continue
      // Transient draft probes (__draft__) must never block a real session tab from applying its own tuning updates.
      if (except && !except.endsWith("\0__draft__") && scope.endsWith("\0__draft__")) continue
      if (now - (scopeLastSeen.get(scope) ?? 0) < IDLE_EVICT_MS) return true
    }
    return false
  }

  /**
   * Closes indexers nobody needs anymore. Runs on a timer, never from a status/search request,
   * so one tab asking for status can no longer shut down units another tab is still using.
   */
  function evictIdleOverrideUnits() {
    const now = Date.now()
    const unreferenced: Cache[] = []
    for (const [key, item] of units.entries()) {
      if (item.isDefault || item.isDefaultConfig || item.disposed) continue
      // Still booting or mid-scan: never interrupt.
      if (!item.entry || item.entry.current().state === "In Progress") continue
      // Some tab asked for this unit recently: keep it, however many units that adds up to.
      if (unitReferencedByFreshScope(key, now)) continue
      if (now - item.lastUsedAt > IDLE_EVICT_MS) {
        units.delete(key)
        unlinkUnit(item.workspaceDir, key)
        void retire(item)
        continue
      }
      unreferenced.push(item)
    }

    // Soft cap applies only to units no tab references anymore.
    if (unreferenced.length <= MAX_ACTIVE_OVERRIDE_UNITS) return
    unreferenced.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    const excess = unreferenced.length - MAX_ACTIVE_OVERRIDE_UNITS
    for (let i = 0; i < excess; i += 1) {
      const victim = unreferenced[i]!
      if (units.get(victim.key) === victim) {
        units.delete(victim.key)
        unlinkUnit(victim.workspaceDir, victim.key)
        void retire(victim)
      }
    }
  }

  let evictTimer: ReturnType<typeof setInterval> | undefined
  function ensureEvictionSweep() {
    if (evictTimer) return
    evictTimer = setInterval(() => {
      try {
        evictIdleOverrideUnits()
      } catch (err) {
        log.warn("idle indexing eviction failed", { err })
      }
    }, EVICT_SWEEP_MS)
    evictTimer.unref?.()
  }

  function watch(hit: Cache) {
    const managed = hit.managed
    if (!managed || hit.disposed) return
    const remaining = managed.retryAt === undefined ? ACCOUNT_CHECK_MS : managed.retryAt - performance.now()
    managed.timer = setTimeout(
      Instance.bind(async () => {
        if (hit.disposed) return
        const revision = accountRevision()
        const changed = revision !== undefined && revision !== managed.revision
        if (!changed && (managed.retryAt === undefined || performance.now() < managed.retryAt)) {
          watch(hit)
          return
        }
        const replacement = startUnit(
          specFromCache(hit),
          hit.instance,
          changed ? 0 : Math.min(managed.attempt + 1, 5),
          retire(hit),
        )
        await replacement.promise
          .then((entry) => entry.publish())
          .catch((err) => log.error("failed to rebuild indexing", { err }))
      }),
      Math.max(0, Math.min(remaining, ACCOUNT_CHECK_MS)),
    )
    managed.timer.unref()
  }

  // Bound concurrent unit boots so opening a workspace with many subfolder units never
  // stampedes the main Bun event loop with 10+ simultaneous git/LanceDB initializations.
  const BOOT_CONCURRENCY = 2
  let activeBoots = 0
  const bootWaiters: Array<() => void> = []
  async function withBootPermit<T>(fn: () => Promise<T>): Promise<T> {
    if (activeBoots >= BOOT_CONCURRENCY) {
      await new Promise<void>((resolve) => bootWaiters.push(resolve))
    }
    activeBoots++
    try {
      return await fn()
    } finally {
      activeBoots--
      bootWaiters.shift()?.()
    }
  }

  function startUnit(spec: UnitSpec, instance: InstanceContext, attempt = 0, retiring?: Promise<void>): Cache {
    const gate = Promise.withResolvers<Entry>()
    void gate.promise.catch(() => {})
    const next: Cache = {
      key: spec.key,
      workspaceDir: spec.workspaceDir,
      unitDir: spec.unitDir,
      relPath: spec.relPath,
      ancestorRoot: spec.ancestorRoot,
      baseline: spec.baseline,
      isDefault: spec.isDefault,
      isDefaultConfig: spec.isDefaultConfig,
      watcherMode: spec.watcherMode,
      sessionOverride: spec.sessionOverride,
      openRouterProviderSort: spec.openRouterProviderSort,
      profile: spec.profile,
      lastUsedAt: Date.now(),
      instance,
      fingerprint: spec.fingerprint || undefined,
      ready: gate.promise,
      resolve: gate.resolve,
      reject: gate.reject,
      controller: new AbortController(),
      promise: Promise.resolve(retiring)
        .then(Instance.bind(() => withBootPermit(() => boot(next, attempt, spec.baseline))))
        .then(
          Instance.bind(async (entry) => {
            if (next.disposed) await entry.dispose()
            else watch(next)
            return entry
          }),
        )
        .catch((err) => {
          next.reject(err)
          if (units.get(spec.key) === next) {
            units.delete(spec.key)
            unlinkUnit(spec.workspaceDir, spec.key)
          }
          throw err
        }),
    }
    units.set(spec.key, next)
    linkUnit(spec.workspaceDir, spec.key)
    if (spec.isDefault && !spec.relPath) defaultUnitKey.set(spec.workspaceDir, spec.key)
    return next
  }

  function getOrStartFallbackUnit(
    workspaceDir: string,
    root: string,
    sessionOverride: SessionIndexingOverride | null,
    instance: InstanceContext,
    readOnly: boolean,
  ): Cache | undefined {
    const fallbackKey = zeroID(workspaceDir, root)
    const existing = units.get(fallbackKey)
    if (existing && !existing.disposed) {
      existing.instance = instance
      existing.lastUsedAt = Date.now()
      return existing
    }
    if (readOnly) return undefined
    return startUnit(
      {
        key: fallbackKey,
        workspaceDir,
        unitDir: workspaceDir,
        relPath: "",
        isDefault: !sessionOverride,
        isDefaultConfig: !sessionOverride,
        watcherMode: "live",
        sessionOverride,
        fingerprint: "",
      },
      instance,
    )
  }

  async function resolveTargets(
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
    opts?: { readOnly?: boolean },
  ): Promise<{
    caches: Cache[]
    missing: string[]
    maxResults: number
    unconsented?: boolean
  }> {
    const readOnly = opts?.readOnly === true
    const instance = Instance.current
    const workspaceDir = instance.directory
    const root = path.join(Global.Path.state, "indexing")

    const sessionOverride =
      inlineOverride !== undefined
        ? parseSessionIndexing(inlineOverride)
        : sessionID
          ? await AppRuntime.runPromise(
              resolveSessionIndexing(sessionID).pipe(Effect.provideService(InstanceRef, instance)),
            ).catch(() => null)
          : null

    // Fast path for default workspace without session override when no conflicting
    // override watcher demands exist on the default unit.
    if (!sessionOverride) {
      const existingDefaultKey = defaultUnitKey.get(workspaceDir)
      const existingDefault = existingDefaultKey ? units.get(existingDefaultKey) : undefined
      const demands = existingDefaultKey ? unitWatcherDemands.get(existingDefaultKey) : undefined
      if (existingDefault && !existingDefault.disposed && (!demands || demands.size <= 1)) {
        existingDefault.instance = instance
        existingDefault.lastUsedAt = Date.now()
        return { caches: [existingDefault], missing: [], maxResults: DEFAULT_SEARCH_LIMIT }
      }
    }

    const disabledEnv = process.env["KILO_DISABLE_CODEBASE_INDEXING"] === "vscode-no-workspace"
    let dirAllowed = false
    if (!disabledEnv) {
      try {
        dirAllowed = allowed(realpathSync.native(workspaceDir))
      } catch {
        dirAllowed = false
      }
    }
    if (disabledEnv || !dirAllowed) {
      const unit = getOrStartFallbackUnit(workspaceDir, root, sessionOverride, instance, readOnly)
      return { caches: unit ? [unit] : [], missing: [], maxResults: DEFAULT_SEARCH_LIMIT }
    }

    const effective = await resolveEffectiveConfig(
      instance,
      sessionOverride,
      undefined,
      undefined,
      undefined,
      sessionID,
      undefined,
      readOnly,
    )
    const maxResults = effective.resolved.searchMaxResults ?? DEFAULT_SEARCH_LIMIT
    if (readOnly && !effective.consented && sessionOverride?.enabled !== true) {
      return { caches: [], missing: [], maxResults, unconsented: true }
    }
    // Folders the workspace root ignore files exclude only ever produce empty stores and idle watchers.
    const requestedPaths = normalizeIncludePaths(effective.resolved.includePaths)
    let includePaths = effective.resolved.includePaths
    if (requestedPaths && requestedPaths.length > 0) {
      const ignoredPaths = await ignoredWorkspaceFolders(workspaceDir, requestedPaths).catch(() => new Set<string>())
      if (ignoredPaths.size > 0) {
        includePaths = requestedPaths.filter((item) => !ignoredPaths.has(item))
        // Never widen to the whole workspace because every selected folder was ignored.
        if (includePaths.length === 0) return { caches: [], missing: [], maxResults }
      }
    }
    const { units: folderSpecs, missing } = resolveSubfolderUnits(workspaceDir, includePaths, effective.baseline)

    if (folderSpecs.length === 0) {
      return { caches: [], missing, maxResults, ...(readOnly && !effective.consented ? { unconsented: true } : {}) }
    }

    const isDefaultScope = sessionOverride === null
    const scopeKey = `${workspaceDir}\0${sessionID ?? (inlineOverride !== undefined ? "__draft__" : "__default__")}`
    const demandedMode: IndexingWatcherMode = effective.resolved.watcherMode === "manual" ? "manual" : "live"
    const platform = process.env["KILO_PLATFORM"] ?? ""
    const resolvedProfile = resolveEmbeddingProfile(
      effective.resolved.embedderProvider,
      effective.resolved.modelId,
      effective.resolved.modelDimension,
    )

    const planned = folderSpecs.map((spec) => {
      const storageIdentity = computeStorageIdentity({
        unitDir: spec.unitDir,
        ancestorRoot: spec.ancestorRoot,
        disabledEnv: false,
        platform,
        consented: effective.consented,
        hasPlugin: effective.hasPlugin,
        baseline: spec.baseline,
        resolved: effective.resolved,
        managed: effective.managed,
      })
      // Key strictly by a hashed storage identity (never raw auth JSON, and never by isDefaultScope or watcherMode)
      // so two tabs targeting the same on-disk LanceDB store share one serialized worker without leaking credentials.
      const storageHash = createHash("sha256").update(storageIdentity).digest("hex").slice(0, 16)
      const key = zeroID(spec.unitDir, root, storageHash)
      return { spec, key }
    })

    if (readOnly) {
      const existingCaches: Cache[] = []
      const profileTarget = resolvedProfile ?? {
        provider: effective.resolved.embedderProvider,
        modelId: effective.resolved.modelId ?? "",
        dimension: effective.resolved.modelDimension ?? 0,
      }
      for (const { spec, key } of planned) {
        const direct = units.get(key)
        if (direct && !direct.disposed) {
          existingCaches.push(direct)
          continue
        }
        // Also find an already-running live unit for this folder + embedding profile (e.g. started via POST /indexing/rescan or Globe)
        const matchingLive = [...units.values()].find(
          (item) =>
            !item.disposed &&
            path.resolve(item.unitDir) === path.resolve(spec.unitDir) &&
            cacheMatchesProfile(item, profileTarget),
        )
        if (matchingLive) existingCaches.push(matchingLive)
      }
      if (existingCaches.length === 0 && !effective.consented) {
        return { caches: [], missing, maxResults, unconsented: true }
      }
      return { caches: existingCaches, missing, maxResults }
    }

    const keepKeys = new Set(planned.map((item) => item.key))
    recordSessionWatcherDemands(scopeKey, keepKeys, demandedMode)
    // Once a real session claims a unit, clear any stale transient __draft__ demand on that unit.
    if (sessionID) {
      const draftScope = `${workspaceDir}\0__draft__`
      for (const key of keepKeys) {
        const demands = unitWatcherDemands.get(key)
        if (demands?.delete(draftScope) && demands.size === 0) unitWatcherDemands.delete(key)
        sessionUnitKeys.get(draftScope)?.delete(key)
      }
    }

    const resolvedCaches: Cache[] = []

    for (const { spec, key } of planned) {
      const effectiveWatcherMode = resolveUnitWatcherMode(key, demandedMode)
      const effectiveResolved: IndexingConfigInput =
        (effective.resolved.watcherMode ?? "live") === effectiveWatcherMode
          ? effective.resolved
          : { ...effective.resolved, watcherMode: effectiveWatcherMode }
      const effectiveOverride: SessionIndexingOverride | null =
        effectiveWatcherMode === demandedMode
          ? sessionOverride
          : { ...(sessionOverride ?? {}), watcherMode: effectiveWatcherMode }
      const unitFingerprint = computeFingerprint({
        unitDir: spec.unitDir,
        ancestorRoot: spec.ancestorRoot,
        disabledEnv: false,
        platform,
        consented: effective.consented,
        hasPlugin: effective.hasPlugin,
        baseline: spec.baseline,
        resolved: effectiveResolved,
        managed: effective.managed,
      })

      const existing = units.get(key)
      // Two tabs can resolve the same folder and embedding profile with slightly different tuning
      // (for example search limits). Rebuilding on every status check made them shut each other's
      // indexer down, so a unit another tab still uses is kept as it is.
      const sharedWithOtherTab = existing ? unitReferencedByFreshScope(key, Date.now(), scopeKey) : false
      if (
        existing &&
        !existing.disposed &&
        existing.watcherMode === effectiveWatcherMode &&
        (!existing.fingerprint || existing.fingerprint === unitFingerprint || sharedWithOtherTab)
      ) {
        existing.instance = instance
        existing.lastUsedAt = Date.now()
        if (resolvedProfile && !existing.profile) existing.profile = resolvedProfile
        if (isDefaultScope) {
          existing.isDefaultConfig = true
          if (folderSpecs.length === 1) {
            existing.isDefault = true
            if (!spec.relPath) defaultUnitKey.set(workspaceDir, key)
          }
        }
        linkUnit(workspaceDir, key)
        resolvedCaches.push(existing)
        continue
      }

      const retiring = existing && !existing.disposed ? retire(existing) : undefined
      const created = startUnit(
        {
          key,
          workspaceDir,
          unitDir: spec.unitDir,
          relPath: spec.relPath,
          ancestorRoot: spec.ancestorRoot,
          baseline: spec.baseline,
          isDefault: isDefaultScope && folderSpecs.length === 1,
          isDefaultConfig: isDefaultScope,
          watcherMode: effectiveWatcherMode,
          sessionOverride: effectiveOverride,
          openRouterProviderSort: effective.resolved.openRouterProviderSort,
          profile: resolvedProfile ?? undefined,
          fingerprint: unitFingerprint,
        },
        instance,
        0,
        retiring,
      )
      resolvedCaches.push(created)
    }

    ensureEvictionSweep()
    return { caches: resolvedCaches, missing, maxResults }
  }

  registerDisposer(async (dir, _workspaceID, reason) => {
    if (reason === "config") return
    const keys = [...(workspaceUnits.get(dir) ?? [])]
    workspaceUnits.delete(dir)
    defaultUnitKey.delete(dir)
    projects.delete(dir)
    clearWorkspaceScopes(dir)
    for (const key of keys) {
      const existing = units.get(key)
      unitWatcherDemands.delete(key)
      if (existing) {
        units.delete(key)
        await retire(existing)
      }
    }
  })

  registerAfterDisposer(async (dir, _workspaceID, reason) => {
    if (reason !== "config") return
    const keys = [...(workspaceUnits.get(dir) ?? [])]
    if (keys.length === 0) return

    const sampleInstance = keys.map((key) => units.get(key)?.instance).find(Boolean)
    let nextDefaultRelPaths: Set<string> | undefined
    let nextDefaultUnitCount: number | undefined
    let nextWorkspaceBaseline: string | undefined
    if (sampleInstance) {
      try {
        const nextWorkspace = await resolveEffectiveConfig(sampleInstance, null)
        nextWorkspaceBaseline = nextWorkspace.baseline
        const nextDefault = resolveSubfolderUnits(dir, nextWorkspace.resolved.includePaths, nextWorkspace.baseline)
        nextDefaultRelPaths = new Set(nextDefault.units.map((u) => u.relPath))
        nextDefaultUnitCount = nextDefault.units.length
      } catch (err) {
        log.warn("failed to evaluate workspace default indexing scope after reload", { err, workspacePath: dir })
      }
    }

    for (const key of keys) {
      const existing = units.get(key)
      if (!existing) {
        unlinkUnit(dir, key)
        continue
      }
      if (!existing.fingerprint) {
        if (units.get(key) === existing) {
          units.delete(key)
          unlinkUnit(dir, key)
        }
        await retire(existing)
        continue
      }
      try {
        const expectedBaseline = !existing.relPath
          ? nextWorkspaceBaseline
          : nextWorkspaceBaseline && existsSync(path.resolve(nextWorkspaceBaseline, existing.relPath))
            ? path.resolve(nextWorkspaceBaseline, existing.relPath)
            : undefined
        const next = await resolveEffectiveConfig(
          existing.instance,
          existing.sessionOverride,
          existing.unitDir,
          existing.ancestorRoot,
          expectedBaseline ?? "",
          undefined,
          undefined,
        )
        const defaultScopeChanged =
          existing.isDefaultConfig &&
          nextDefaultRelPaths !== undefined &&
          (!nextDefaultRelPaths.has(existing.relPath) || (existing.isDefault && nextDefaultUnitCount !== 1))
        if (!defaultScopeChanged && next.fingerprint === existing.fingerprint) {
          log.info("preserving running indexing worker after non-indexing config change", {
            workspacePath: existing.unitDir,
            unitKey: key,
          })
          continue
        }
        log.info("retiring indexing worker after indexing config change", {
          workspacePath: existing.unitDir,
          unitKey: key,
        })
      } catch (err) {
        log.warn("failed to compare indexing config after reload; retiring worker", {
          err,
          workspacePath: existing.unitDir,
          unitKey: key,
        })
      }
      if (units.get(key) === existing) {
        units.delete(key)
        unlinkUnit(dir, key)
      }
      await retire(existing)
    }
    if (!workspaceUnits.has(dir)) projects.delete(dir)
  })

  export async function init(sessionID?: string) {
    const { caches } = await resolveTargets(sessionID)
    for (const item of caches) {
      void item.promise.catch((err) => {
        log.error("failed to initialize indexing", { err })
      })
    }
    await Promise.all(caches.map((item) => item.ready))
  }

  /** VS Code supplies machine-local project consent before indexing can start. */
  export async function setConsent(enabled: boolean) {
    if (process.env["KILO_PLATFORM"] !== "vscode") return
    const dir = Instance.directory
    const project = (await AppRuntime.runPromise(primaryWorktree(dir))) ?? dir
    if (consent.get(project) === enabled) return
    consent.set(project, enabled)
    const dirs = [...workspaceUnits.keys()].filter(
      (workspaceDir) => (projects.get(workspaceDir) ?? workspaceDir) === project,
    )
    for (const workspaceDir of dirs) {
      const keys = [...(workspaceUnits.get(workspaceDir) ?? [])]
      for (const key of keys) {
        const existing = units.get(key)
        // Explicit per-tab indexing units manage their own consent and must survive
        // workspace-wide consent resets from newly opened or reconnecting tabs.
        if (existing?.sessionOverride?.enabled === true) continue
        unlinkUnit(workspaceDir, key)
        if (existing) {
          units.delete(key)
          await retire(existing)
        }
      }
      if (!workspaceUnits.has(workspaceDir)) {
        projects.delete(workspaceDir)
      }
    }
  }

  /** True when VS Code has supplied consent for the project of the directory. */
  export async function consented(dir: string) {
    const project = projects.get(dir) ?? (await AppRuntime.runPromise(primaryWorktree(dir))) ?? dir
    projects.set(dir, project)
    return consent.get(project) === true
  }

  async function resolvePhysicalCollectionOverride(
    instance: InstanceContext,
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
  ): Promise<{ collection: VectorDatabaseCollection; override: SessionIndexingOverride } | null> {
    const override =
      inlineOverride !== undefined
        ? parseSessionIndexing(inlineOverride)
        : sessionID
          ? await AppRuntime.runPromise(
              resolveSessionIndexing(sessionID).pipe(Effect.provideService(InstanceRef, instance)),
            ).catch(() => null)
          : null
    if (!override?.collectionId || override.enabled === false) return null
    const root = path.join(Global.Path.state, "indexing")
    const collections = await readCollections(root)
    const found = collections.find((c) => c.id === override.collectionId && c.kind === "physical" && c.dbName)
    if (!found) return null
    return { collection: found, override }
  }

  export async function current(
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
    opts?: { readOnly?: boolean },
  ): Promise<Status> {
    const instance = Instance.current
    const physical = await resolvePhysicalCollectionOverride(instance, sessionID, inlineOverride)
    if (physical) {
      const root = path.join(Global.Path.state, "indexing")
      const effective = await resolveEffectiveConfig(
        instance,
        physical.override,
        instance.directory,
        undefined,
        "",
        sessionID,
        undefined,
        opts?.readOnly === true,
      )
      const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      const dbPath = path.join(lancedbDir, physical.collection.dbName!)
      if (!(await pathExists(dbPath))) {
        return failed(new Error(`Merged snapshot "${physical.collection.name}" is missing from disk.`))
      }
      return {
        state: "Complete",
        message: `Merged snapshot ready (${physical.collection.name})`,
        processedFiles: 1,
        totalFiles: 1,
        percent: 100,
      }
    }

    const { caches, missing, unconsented } = await resolveTargets(sessionID, inlineOverride, opts)
    if (caches.length === 0) {
      if (unconsented) return noConsent()
      if (missing.length > 0) {
        return failed(new Error(`Selected indexing folder(s) not found: ${missing.join(", ")}`))
      }
      return disabledIndexingStatus()
    }
    const entries = await Promise.all(caches.map((item) => item.ready))
    for (const entry of entries) entry.scope(WorkspaceContext.workspaceID)
    return aggregateStatuses(
      entries.map((entry) => entry.current()),
      caches.length,
    )
  }

  export async function rescan(sessionID?: string, inlineOverride?: SessionIndexingOverride | null): Promise<Status> {
    const instance = Instance.current
    const physical = await resolvePhysicalCollectionOverride(instance, sessionID, inlineOverride)
    if (physical) {
      return current(sessionID, inlineOverride)
    }
    const previouslyInitialized = new Set<string>()
    for (const [k, item] of units.entries()) {
      if (!item.disposed && item.entry?.initialized) previouslyInitialized.add(k)
    }
    const { caches, missing } = await resolveTargets(sessionID, inlineOverride)
    if (caches.length === 0) {
      if (missing.length > 0) {
        return failed(new Error(`Selected indexing folder(s) not found: ${missing.join(", ")}`))
      }
      return disabledIndexingStatus()
    }
    const entries = await Promise.all(caches.map((item) => item.promise))
    for (const entry of entries) entry.scope(WorkspaceContext.workspaceID)
    const statuses = await Promise.all(
      entries.map((entry, idx) => {
        const cache = caches[idx]!
        if (!previouslyInitialized.has(cache.key) && entry.current().state === "Complete") {
          return Promise.resolve(entry.current())
        }
        return entry.rescan ? entry.rescan() : Promise.resolve(entry.current())
      }),
    )
    return aggregateStatuses(statuses, caches.length)
  }

  export async function models() {
    return fetchKiloEmbeddingModelCatalog()
  }

  export async function warnings(
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
    opts?: { readOnly?: boolean },
  ): Promise<IndexingWarning[]> {
    const { caches } = await resolveTargets(sessionID, inlineOverride, opts)
    if (caches.length === 0) return []
    const entries = await Promise.all(caches.map((item) => item.ready))
    const merged = new Map<string, IndexingWarning>()
    for (const entry of entries) {
      entry.scope(WorkspaceContext.workspaceID)
      for (const item of entry.warnings()) {
        merged.set(indexingWarningKey(item), item)
      }
    }
    return [...merged.values()]
  }

  export function ready(): boolean {
    const keys = workspaceUnits.get(Instance.directory)
    if (!keys || keys.size === 0) return false
    for (const key of keys) {
      const entry = units.get(key)?.entry
      if (entry?.initialized && entry.current().state !== "Disabled") return true
    }
    return false
  }

  export async function available(sessionID?: string): Promise<boolean> {
    const instance = Instance.current
    const physical = await resolvePhysicalCollectionOverride(instance, sessionID)
    if (physical) {
      const root = path.join(Global.Path.state, "indexing")
      const effective = await resolveEffectiveConfig(
        instance,
        physical.override,
        instance.directory,
        undefined,
        "",
        sessionID,
      )
      const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      return pathExists(path.join(lancedbDir, physical.collection.dbName!))
    }
    const { caches } = await resolveTargets(sessionID)
    if (caches.length === 0) return false
    const entries = await Promise.all(caches.map((item) => item.ready))
    for (const entry of entries) entry.scope(WorkspaceContext.workspaceID)
    return entries.some((entry) => entry.initialized && entry.current().state !== "Disabled")
  }

  export async function search(
    query: string,
    directoryPrefix?: string,
    sessionID?: string,
  ): Promise<VectorStoreSearchResult[]> {
    const instance = Instance.current
    const physical = await resolvePhysicalCollectionOverride(instance, sessionID)
    if (physical) {
      const root = path.join(Global.Path.state, "indexing")
      const effective = await resolveEffectiveConfig(
        instance,
        {
          ...physical.override,
          enabled: true,
          provider: physical.collection.provider,
          model: physical.collection.modelId,
          dimension: physical.collection.dimension,
        },
        instance.directory,
        undefined,
        "",
        sessionID,
      )
      const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      await LanceDBRuntime.ensure("lancedb")
      const configManager = new CodeIndexConfigManager(effective.resolved, effective.managed)
      const profile = {
        provider: physical.collection.provider,
        modelId: physical.collection.modelId,
        dimension: physical.collection.dimension,
      }
      const cache = new CacheManager(root, instance.directory, profile)
      const factory = new CodeIndexServiceFactory(configManager, instance.directory, cache, root)
      const embedder = factory.createEmbedder()
      const store = new LanceDBVectorStore(
        instance.directory,
        profile.dimension,
        lancedbDir,
        profile,
        physical.collection.dbName,
      )
      try {
        await store.openExisting()
        const response = await embedder.createEmbeddings([query])
        const vector = response.embeddings[0]
        if (!vector) return []
        const cfg = configManager.getConfig()
        return await store.search(vector, directoryPrefix, cfg.searchMinScore, cfg.searchMaxResults)
      } finally {
        await store.close().catch(() => undefined)
      }
    }

    const { caches, maxResults } = await resolveTargets(sessionID)
    if (caches.length === 0) return []

    // Single whole-workspace unit fast path
    if (caches.length === 1 && !caches[0]!.relPath) {
      const item = caches[0]!
      const entry = await item.promise
      entry.scope(WorkspaceContext.workspaceID)
      if (!entry.initialized || entry.current().state === "Disabled" || !entry.engine) return []
      if (item.managed?.problem) throw item.managed.problem
      return entry.engine.search(query, directoryPrefix)
    }

    // Design 2 multi-unit fan-out and score merge with workspace-relative path re-prefixing
    const matched = caches
      .map((item) => ({ item, mapped: mapPrefixToUnit(directoryPrefix, item.relPath) }))
      .filter((entry) => entry.mapped.match)
    if (matched.length === 0) return []

    const batches = await Promise.all(
      matched.map(async ({ item, mapped }) => {
        const entry = await item.promise
        entry.scope(WorkspaceContext.workspaceID)
        if (!entry.initialized || entry.current().state === "Disabled" || !entry.engine) return []
        if (item.managed?.problem) throw item.managed.problem
        const hits = await entry.engine.search(query, mapped.prefix)
        if (!item.relPath) return hits
        return hits.map((hit) => {
          const rawFilePath = hit.payload?.filePath
          if (typeof rawFilePath !== "string" || !hit.payload) return hit
          return {
            ...hit,
            payload: {
              ...hit.payload,
              filePath: path.posix.join(item.relPath, rawFilePath.replaceAll("\\", "/")),
            },
          }
        })
      }),
    )

    const merged = new Map<string, VectorStoreSearchResult>()
    for (const list of batches) {
      for (const result of list) {
        const key = [
          result.payload?.filePath,
          result.payload?.startLine,
          result.payload?.endLine,
          result.payload?.codeChunk,
        ].join("\0")
        const prev = merged.get(key)
        if (!prev || result.score > prev.score) {
          merged.set(key, result)
        }
      }
    }

    return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, maxResults)
  }

  export type DatabaseEntry = VectorDatabaseInfo & {
    running: boolean
    status: Status
  }

  export type DatabaseActionType = "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete"

  async function resolveStorageDirs(instance: InstanceContext) {
    const root = path.join(Global.Path.state, "indexing")
    const effective = await resolveEffectiveConfig(instance, null)
    const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
    await LanceDBRuntime.ensure("lancedb").catch(() => undefined)
    return { root, lancedbDir, effective }
  }

  function findLiveUnitsForTarget(target: {
    kind: VectorDatabaseInfo["kind"]
    workspacePath: string
    includePaths: string[]
    provider: EmbedderProvider
    modelId: string
    dimension: number
  }): Cache[] {
    const targetDirs = new Set(
      target.kind === "unit" || target.includePaths.length === 0
        ? [path.resolve(target.workspacePath)]
        : target.includePaths.map((sub) => path.resolve(target.workspacePath, sub)),
    )
    const found: Cache[] = []
    for (const item of units.values()) {
      if (item.disposed) continue
      if (targetDirs.has(path.resolve(item.unitDir)) && cacheMatchesProfile(item, target)) {
        found.push(item)
      }
    }
    return found
  }

  async function retireUnitsForDirs(
    targetDirs: Set<string>,
    profile?: { provider: EmbedderProvider; modelId?: string; dimension?: number },
  ) {
    const toRetire: Array<[string, Cache]> = []
    for (const [key, item] of units.entries()) {
      if (targetDirs.has(path.resolve(item.unitDir)) && cacheMatchesProfile(item, profile)) {
        toRetire.push([key, item])
      }
    }
    for (const [key, item] of toRetire) {
      units.delete(key)
      unlinkUnit(item.workspaceDir, key)
      unitWatcherDemands.delete(key)
      await retire(item)
    }
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }

  export async function listDatabases(): Promise<{
    workspacePath: string
    lancedbDirectory: string
    totalDiskBytes: number
    databases: DatabaseEntry[]
  }> {
    const instance = Instance.current
    const workspaceDir = path.resolve(instance.directory)
    const { root, lancedbDir } = await resolveStorageDirs(instance)
    const discovered = await discoverVectorDatabases({
      cacheDirectory: root,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
    })

    const databases: DatabaseEntry[] = await Promise.all(
      discovered.map(async (db) => {
        if (db.kind === "physical") {
          const ready = Boolean(db.dbPath && (await pathExists(db.dbPath)))
          const status: Status = ready
            ? {
                state: "Complete",
                message: `Physical snapshot (${db.chunkCount.toLocaleString()} chunks)`,
                processedFiles: db.fileCount,
                totalFiles: db.fileCount,
                percent: 100,
              }
            : disabledIndexingStatus("Snapshot files missing.")
          return { ...db, running: false, status }
        }

        const targetDirs = new Set(
          db.kind === "unit"
            ? [path.resolve(db.workspacePath)]
            : db.includePaths.length === 0
              ? [path.resolve(db.workspacePath)]
              : db.includePaths.map((sub) => path.resolve(db.workspacePath, sub)),
        )
        const live = [...units.values()].filter((u) => {
          if (u.disposed || !targetDirs.has(path.resolve(u.unitDir)) || !cacheMatchesProfile(u, db)) return false
          const curState = u.entry?.current().state
          return curState !== "Disabled"
        })
        if (live.length > 0) {
          const statuses = live.map((u) => u.entry?.current() ?? pending())
          return {
            ...db,
            running: true,
            status: aggregateStatuses(statuses, targetDirs.size),
          }
        }
        const status: Status = db.complete
          ? {
              state: "Complete",
              message: `Indexed (${db.chunkCount.toLocaleString()} chunks)`,
              processedFiles: db.fileCount,
              totalFiles: db.fileCount,
              percent: 100,
            }
          : db.chunkCount > 0
            ? {
                state: "Standby",
                message: `Partial index (${db.chunkCount.toLocaleString()} chunks, resumable)`,
                processedFiles: db.fileCount,
                totalFiles: db.fileCount,
                percent: 0,
              }
            : disabledIndexingStatus("Not indexed yet.")
        return { ...db, running: false, status }
      }),
    )

    // Avoid double-counting virtual collection sizes in totalDiskBytes.
    const totalDiskBytes = databases.filter((d) => d.kind !== "virtual").reduce((sum, d) => sum + d.diskBytes, 0)

    return {
      workspacePath: workspaceDir,
      lancedbDirectory: lancedbDir,
      totalDiskBytes,
      databases,
    }
  }

  export async function createDatabase(input: {
    name?: string
    includePaths: string[]
    provider?: EmbedderProvider
    model?: string | null
    dimension?: number | null
    watcherMode?: IndexingWatcherMode
    startNow?: boolean
  }): Promise<{ collection: VectorDatabaseCollection; databases: DatabaseEntry[]; message: string }> {
    const instance = Instance.current
    const workspaceDir = path.resolve(instance.directory)
    const { root, lancedbDir, effective } = await resolveStorageDirs(instance)
    const normalizedPaths = normalizeIncludePaths(input.includePaths) ?? []
    const provider: EmbedderProvider = input.provider ?? effective.resolved.embedderProvider
    const modelId = (input.model ?? effective.resolved.modelId ?? "").trim()
    const profile = resolveEmbeddingProfile(
      provider,
      modelId || undefined,
      input.dimension ?? effective.resolved.modelDimension,
    )
    if (!profile || profile.dimension <= 0) {
      throw new Error(
        `Cannot resolve embedding dimension for "${provider}/${modelId || "default"}". Set an explicit dimension.`,
      )
    }

    const defaultName =
      normalizedPaths.length === 0
        ? `Whole Workspace (${path.basename(workspaceDir)})`
        : normalizedPaths.length === 1
          ? normalizedPaths[0]!
          : normalizedPaths.slice(0, 2).join(" + ") +
            (normalizedPaths.length > 2 ? ` (+${normalizedPaths.length - 2})` : "")
    const name = input.name?.trim() || defaultName
    const now = Date.now()
    const idSeed = JSON.stringify([
      workspaceDir,
      normalizedPaths,
      profile.provider,
      profile.modelId,
      profile.dimension,
      now,
    ])
    const id = `col-${createHash("sha256").update(idSeed).digest("hex").slice(0, 12)}`
    const collection: VectorDatabaseCollection = {
      id,
      name,
      workspacePath: workspaceDir,
      kind: "virtual",
      includePaths: normalizedPaths,
      provider: profile.provider,
      modelId: profile.modelId,
      dimension: profile.dimension,
      watcherMode: input.watcherMode ?? "live",
      createdAt: now,
      updatedAt: now,
    }
    if (normalizedPaths.length > 0) {
      const { missing: invalidFolders } = resolveSubfolderUnits(workspaceDir, normalizedPaths)
      if (invalidFolders.length > 0) {
        throw new Error(`Folder(s) not found: ${invalidFolders.join(", ")}`)
      }
    }
    await upsertCollection(root, collection)

    let slicedFolders = 0
    let slicedFiles = 0
    let slicedChunks = 0
    const sliceSources = new Set<string>()
    if (normalizedPaths.length > 0 && (effective.resolved.vectorStoreProvider ?? "lancedb") === "lancedb") {
      for (const relPath of normalizedPaths) {
        const sliced = await tryAutoSliceSubfolderDatabase({
          workspacePath: workspaceDir,
          subfolder: relPath,
          cacheDirectory: root,
          lancedbDirectory: lancedbDir,
          profile,
          fileExtensions: effective.resolved.fileExtensions,
        }).catch((err) => {
          log.warn("auto-slice during createDatabase failed; will fall back to normal indexing", { err, relPath })
          return null
        })
        if (sliced?.sliced) {
          slicedFolders += 1
          slicedFiles += sliced.extractedFiles
          slicedChunks += sliced.extractedChunks
          if (sliced.sourceName) sliceSources.add(sliced.sourceName)
        }
      }
    }

    if (input.startNow !== false) {
      const override: SessionIndexingOverride = {
        enabled: true,
        provider: profile.provider,
        model: profile.modelId,
        dimension: profile.dimension,
        includePaths: normalizedPaths,
        watcherMode: collection.watcherMode ?? "live",
      }
      const { caches, missing } = await resolveTargets(`__globe__:${id}`, override)
      if (missing.length > 0) {
        throw new Error(`Folder(s) not found: ${missing.join(", ")}`)
      }
      for (const item of caches) {
        void item.promise.catch((err) => log.error("failed to start database indexing", { err, id }))
      }
    }

    const listed = await listDatabases()
    const sourceLabel = sliceSources.size > 0 ? [...sliceSources].join(", ") : "existing workspace index"
    let message: string
    if (slicedFolders > 0 && slicedFolders === normalizedPaths.length) {
      message = `Created "${name}" — auto-sliced ${slicedFiles.toLocaleString()} files (${slicedChunks.toLocaleString()} chunks) locally from ${sourceLabel} (zero re-embedding).`
    } else if (slicedFolders > 0) {
      message = `Created "${name}" — auto-sliced ${slicedFolders}/${normalizedPaths.length} folder(s) (${slicedFiles.toLocaleString()} files, ${slicedChunks.toLocaleString()} chunks) from ${sourceLabel}${input.startNow !== false ? "; indexing remaining folder(s)." : "."}`
    } else {
      message = input.startNow !== false ? `Created "${name}" and started indexing.` : `Created "${name}".`
    }
    return {
      collection,
      databases: listed.databases,
      message,
    }
  }

  export async function runDatabaseAction(input: {
    id: string
    action: DatabaseActionType
  }): Promise<{ ok: boolean; message: string; databases: DatabaseEntry[] }> {
    const instance = Instance.current
    const workspaceDir = path.resolve(instance.directory)
    const { root, lancedbDir } = await resolveStorageDirs(instance)
    const discovered = await discoverVectorDatabases({
      cacheDirectory: root,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
    })
    const target = discovered.find((d) => d.id === input.id)
    if (!target) {
      throw new Error(`Vector database "${input.id}" was not found.`)
    }
    if (input.action !== "pause" && !target.inWorkspace) {
      throw new Error(`Cannot ${input.action} vector database "${target.name}" outside the current workspace.`)
    }

    const targetUnitDirs = new Set(
      target.kind === "unit"
        ? [path.resolve(target.workspacePath)]
        : target.includePaths.length === 0
          ? [path.resolve(target.workspacePath)]
          : target.includePaths.map((sub) => path.resolve(target.workspacePath, sub)),
    )

    const targetProfile = {
      provider: target.provider,
      modelId: target.modelId,
      dimension: target.dimension,
    }

    const matchesTargetProfile = (u: VectorDatabaseInfo) =>
      u.provider === target.provider &&
      (!target.modelId || !u.modelId || u.modelId === target.modelId) &&
      (!target.dimension || !u.dimension || u.dimension === target.dimension)

    let message = ""
    switch (input.action) {
      case "start":
      case "rescan": {
        if (target.kind === "physical") {
          message = `"${target.name}" is a physical snapshot copy and does not run background scans.`
          break
        }
        const override: SessionIndexingOverride = {
          enabled: true,
          provider: target.provider,
          model: target.modelId || undefined,
          dimension: target.dimension > 0 ? target.dimension : undefined,
          includePaths: target.includePaths,
          watcherMode: target.watcherMode ?? "live",
        }
        const { caches, missing } = await resolveTargets(`__globe__:${target.id}`, override)
        if (missing.length > 0) {
          throw new Error(`Folder(s) not found: ${missing.join(", ")}`)
        }
        if (input.action === "rescan") {
          const entries = await Promise.all(caches.map((item) => item.promise))
          await Promise.all(entries.map((entry) => (entry.rescan ? entry.rescan() : Promise.resolve(entry.current()))))
          message = `Started rescan for "${target.name}".`
        } else {
          for (const item of caches) {
            if (item.entry && !item.entry.engine && (item.entry.current().state === "Error" || item.retryTimer)) {
              void rebootUnit(item, 0).catch((err) =>
                log.error("failed to restart database indexing", { err, id: target.id }),
              )
              continue
            }
            void item.promise.catch((err) => log.error("failed to start database indexing", { err, id: target.id }))
          }
          message = `Started indexing "${target.name}".`
        }
        break
      }
      case "pause": {
        const live = findLiveUnitsForTarget(target)
        for (const item of live) {
          units.delete(item.key)
          unlinkUnit(item.workspaceDir, item.key)
          unitWatcherDemands.delete(item.key)
          await retire(item)
        }
        message = live.length > 0 ? `Paused indexing for "${target.name}".` : `"${target.name}" is already paused.`
        break
      }
      case "compact": {
        if (target.kind === "virtual") {
          const unitDbs = discovered.filter(
            (d) =>
              d.kind === "unit" &&
              d.dbPath &&
              targetUnitDirs.has(path.resolve(d.workspacePath)) &&
              matchesTargetProfile(d),
          )
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          let reclaimed = 0
          for (const u of unitDbs) {
            const res = await compactVectorDatabase(u.dbPath!)
            reclaimed += res.reclaimedBytes
          }
          message = `Compacted "${target.name}" (${unitDbs.length} unit store${unitDbs.length === 1 ? "" : "s"}, reclaimed ${formatBytes(reclaimed)}).`
        } else if (target.dbPath) {
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          const res = await compactVectorDatabase(target.dbPath)
          message = `Compacted "${target.name}" (${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}, reclaimed ${formatBytes(res.reclaimedBytes)}).`
        }
        break
      }
      case "prune": {
        if (target.kind === "physical") {
          if (!target.dbPath) throw new Error(`Snapshot "${target.name}" has no on-disk store.`)
          const res = await pruneVectorDatabase({
            dbPath: target.dbPath,
            cachePath: target.cachePath,
            unitDir: target.workspacePath,
          })
          message = `Pruned "${target.name}": removed ${res.removedFiles} files (${res.removedChunks.toLocaleString()} chunks), reclaimed ${formatBytes(res.reclaimedBytes)}.`
        } else if (target.kind === "virtual") {
          const unitDbs = discovered.filter(
            (d) =>
              d.kind === "unit" &&
              d.dbPath &&
              targetUnitDirs.has(path.resolve(d.workspacePath)) &&
              matchesTargetProfile(d),
          )
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          let files = 0
          let chunks = 0
          let reclaimed = 0
          for (const u of unitDbs) {
            const ancestorRoot = path.resolve(u.workspacePath) === workspaceDir ? undefined : workspaceDir
            const res = await pruneVectorDatabase({
              dbPath: u.dbPath!,
              cachePath: u.cachePath,
              unitDir: u.workspacePath,
              ancestorRoot,
            })
            files += res.removedFiles
            chunks += res.removedChunks
            reclaimed += res.reclaimedBytes
          }
          message = `Pruned "${target.name}": removed ${files} stale/ignored files (${chunks.toLocaleString()} chunks), reclaimed ${formatBytes(reclaimed)}.`
        } else if (target.dbPath) {
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          const ancestorRoot = path.resolve(target.workspacePath) === workspaceDir ? undefined : workspaceDir
          const res = await pruneVectorDatabase({
            dbPath: target.dbPath,
            cachePath: target.cachePath,
            unitDir: target.workspacePath,
            ancestorRoot,
          })
          message = `Pruned "${target.name}": removed ${res.removedFiles} stale/ignored files (${res.removedChunks.toLocaleString()} chunks), reclaimed ${formatBytes(res.reclaimedBytes)}.`
        }
        break
      }
      case "clear": {
        if (target.kind === "virtual") {
          const unitDbs = discovered.filter(
            (d) => d.kind === "unit" && targetUnitDirs.has(path.resolve(d.workspacePath)) && matchesTargetProfile(d),
          )
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          for (const u of unitDbs) {
            await deleteVectorDatabaseFiles({ dbPath: u.dbPath, cachePath: u.cachePath })
          }
          message = `Cleared on-disk vectors for "${target.name}".`
        } else {
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          await deleteVectorDatabaseFiles({ dbPath: target.dbPath, cachePath: target.cachePath })
          message = `Cleared "${target.name}".`
        }
        break
      }
      case "delete": {
        if (target.kind === "virtual") {
          await removeCollection(root, target.id)
          message = `Removed virtual collection "${target.name}" (underlying folder databases kept intact).`
        } else if (target.kind === "physical") {
          await deleteVectorDatabaseFiles({ dbPath: target.dbPath, cachePath: target.cachePath })
          await removeCollection(root, target.id)
          message = `Deleted physical snapshot "${target.name}".`
        } else {
          await retireUnitsForDirs(targetUnitDirs, targetProfile)
          await deleteVectorDatabaseFiles({ dbPath: target.dbPath, cachePath: target.cachePath })
          message = `Deleted vector database "${target.name}".`
        }
        break
      }
    }

    const listed = await listDatabases()
    return { ok: true, message, databases: listed.databases }
  }

  export async function mergeDatabases(input: {
    name: string
    sourceIds: string[]
    mode: "virtual" | "physical"
  }): Promise<{ collection: VectorDatabaseCollection; message: string; databases: DatabaseEntry[] }> {
    const instance = Instance.current
    const workspaceDir = path.resolve(instance.directory)
    const { root, lancedbDir } = await resolveStorageDirs(instance)
    const discovered = await discoverVectorDatabases({
      cacheDirectory: root,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
    })

    const selected = input.sourceIds
      .map((id) => discovered.find((d) => d.id === id))
      .filter((d): d is VectorDatabaseInfo => Boolean(d))
    if (selected.length < 2) {
      throw new Error("Select at least 2 existing databases to merge.")
    }
    const outside = selected.find((item) => !item.inWorkspace)
    if (outside) {
      throw new Error(`Cannot merge vector database "${outside.name}" outside the current workspace.`)
    }

    const sources: MergeSourceDescriptor[] = []
    if (input.mode === "virtual") {
      for (const item of selected) {
        sources.push({
          id: item.id,
          kind: item.kind,
          workspacePath: item.workspacePath,
          includePaths: item.includePaths,
          dbPath: item.dbPath,
          cachePath: item.cachePath,
          provider: item.provider,
          modelId: item.modelId,
          dimension: item.dimension,
        })
      }
    } else {
      // Expand any virtual source into its constituent physical/unit stores while keeping every source intact.
      const seenDbPaths = new Set<string>()
      for (const item of selected) {
        if (item.kind === "virtual") {
          const dirs = new Set(
            item.includePaths.length === 0
              ? [path.resolve(item.workspacePath)]
              : item.includePaths.map((sub) => path.resolve(item.workspacePath, sub)),
          )
          const matchingUnits = discovered.filter(
            (d) =>
              d.kind === "unit" &&
              d.dbPath &&
              dirs.has(path.resolve(d.workspacePath)) &&
              d.provider === item.provider &&
              d.modelId === item.modelId &&
              d.dimension === item.dimension,
          )
          if (matchingUnits.length === 0) {
            throw new Error(`Virtual collection "${item.name}" has no indexed unit stores on disk yet.`)
          }
          for (const u of matchingUnits) {
            if (seenDbPaths.has(u.dbPath!)) continue
            seenDbPaths.add(u.dbPath!)
            sources.push({
              id: u.id,
              kind: u.kind,
              workspacePath: u.workspacePath,
              includePaths: u.includePaths,
              dbPath: u.dbPath,
              cachePath: u.cachePath,
              provider: u.provider,
              modelId: u.modelId,
              dimension: u.dimension,
            })
          }
        } else {
          if (!item.dbPath || !(await pathExists(item.dbPath))) {
            throw new Error(`Database "${item.name}" has no on-disk vectors yet.`)
          }
          if (seenDbPaths.has(item.dbPath)) continue
          seenDbPaths.add(item.dbPath)
          sources.push({
            id: item.id,
            kind: item.kind,
            workspacePath: item.workspacePath,
            includePaths: item.includePaths,
            dbPath: item.dbPath,
            cachePath: item.cachePath,
            provider: item.provider,
            modelId: item.modelId,
            dimension: item.dimension,
          })
        }
      }
      // Pause active writers on source directories briefly during snapshot read to avoid mid-write races.
      const retireDirs = new Set(sources.map((s) => path.resolve(s.workspacePath)))
      const firstSource = sources[0]
      await retireUnitsForDirs(
        retireDirs,
        firstSource
          ? { provider: firstSource.provider, modelId: firstSource.modelId, dimension: firstSource.dimension }
          : undefined,
      )
    }

    const result = await mergeVectorDatabases({
      cacheDirectory: root,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
      name: input.name,
      sources,
      mode: input.mode,
    })

    const listed = await listDatabases()
    const message =
      input.mode === "virtual"
        ? `Created virtual merged collection "${result.collection.name}" (sources kept intact, 0 extra disk).`
        : `Created physical merged snapshot "${result.collection.name}" (${result.mergedChunks.toLocaleString()} chunks, ${formatBytes(result.diskBytes)}; sources kept intact).`

    return {
      collection: result.collection,
      message,
      databases: listed.databases,
    }
  }
}
