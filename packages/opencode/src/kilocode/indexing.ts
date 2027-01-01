import z from "zod"
import { createHash, randomUUID } from "crypto"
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
  computeCacheFilename,
  computeLanceDBName,
  deleteVectorDatabaseFiles,
  discoverVectorDatabases,
  invalidateVectorDatabaseCache,
  isTransientFsError,
  measureDirectorySizeBytes,
  mergeVectorDatabases,
  pruneVectorDatabase,
  readCollections,
  recordMaintenanceHistory,
  removeCollection,
  resolveEmbeddingProfile,
  resolveVirtualUnitMembers,
  sanitizeShortError,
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
  DEFAULT_SEARCH_MIN_SCORE,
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
import type { MaintainInput, MaintainResult } from "./indexing-worker-protocol"
import { buildFleetTarget, createIndexingFleet, enumerateFleetTargets, type FleetBridge } from "./indexing-fleet"
import {
  mapPrefixToUnit,
  planMembers,
  planStores,
  searchStores,
  type FederationDeps,
  type StorePlan,
} from "./indexing-federation"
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

  export type FleetAction = import("./indexing-fleet").FleetAction
  export type FleetJobState = import("./indexing-fleet").FleetJobState
  export type FleetTrigger = import("./indexing-fleet").FleetTrigger
  export type FleetJobSnapshot = import("./indexing-fleet").FleetJobSnapshot
  export type MaintenanceItemSnapshot = import("./indexing-fleet").MaintenanceItemSnapshot
  export type MaintenanceQueueSnapshot = import("./indexing-fleet").MaintenanceQueueSnapshot
  export type FleetProfile = import("./indexing-fleet").FleetProfile
  export type FleetTarget = import("./indexing-fleet").FleetTarget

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
    fleetLeases?: Set<string>
    fleetListeners?: Set<() => void>
    retireWhenIdle?: boolean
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

  type StorageScopeInput = {
    unitDir: string
    ancestorRoot?: string
    baseline?: string
    consented: boolean
    hasPlugin: boolean
    managed: boolean
    resolved: IndexingConfigInput
  }

  function unitStorageKey(input: StorageScopeInput): string {
    const storageIdentity = computeStorageIdentity({
      unitDir: input.unitDir,
      ancestorRoot: input.ancestorRoot,
      disabledEnv: false,
      platform: process.env["KILO_PLATFORM"] ?? "",
      consented: input.consented,
      hasPlugin: input.hasPlugin,
      baseline: input.baseline,
      resolved: input.resolved,
      managed: input.managed,
    })
    // Key strictly by a hashed storage identity (never raw auth JSON, and never by isDefaultScope or watcherMode)
    // so two tabs targeting the same on-disk LanceDB store share one serialized worker without leaking credentials.
    const storageHash = createHash("sha256").update(storageIdentity).digest("hex").slice(0, 16)
    return zeroID(input.unitDir, path.join(Global.Path.state, "indexing"), storageHash)
  }

  function unitFingerprintFor(
    spec: { unitDir: string; ancestorRoot?: string; baseline?: string },
    effective: { consented: boolean; hasPlugin: boolean; managed: boolean },
    effectiveResolved: IndexingConfigInput,
  ): string {
    return computeFingerprint({
      unitDir: spec.unitDir,
      ancestorRoot: spec.ancestorRoot,
      disabledEnv: false,
      platform: process.env["KILO_PLATFORM"] ?? "",
      consented: effective.consented,
      hasPlugin: effective.hasPlugin,
      baseline: spec.baseline,
      resolved: effectiveResolved,
      managed: effective.managed,
    })
  }

  const profileKeyOf = (p: { provider?: string; modelId?: string; dimension?: number }) =>
    `${p.provider ?? ""}\0${p.modelId ?? ""}\0${p.dimension ?? 0}`

  const STOP_REASON_TTL_MS = 24 * 60 * 60_000
  const STOP_REASON_MAX = 500
  const PARTIAL_DEFAULT_REASON = "Partial index incomplete — resumable"
  const stopReasons = new Map<string, { reason: string; at: number }>()

  function pruneStopReasons(now = Date.now()) {
    for (const [k, entry] of stopReasons) {
      if (now - entry.at > STOP_REASON_TTL_MS) stopReasons.delete(k)
    }
    if (stopReasons.size <= STOP_REASON_MAX) return
    const ordered = [...stopReasons.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const pair of ordered.slice(0, stopReasons.size - STOP_REASON_MAX)) stopReasons.delete(pair[0])
  }

  function setStopReason(
    unitDir: string,
    profile: { provider: string; modelId?: string; dimension?: number } | undefined,
    reason: unknown,
  ) {
    if (!profile) return
    const raw = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : ""
    const text =
      sanitizeShortError(raw, 300)
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .trim() || raw.slice(0, 300).trim()
    if (!text) return
    const now = Date.now()
    pruneStopReasons(now)
    stopReasons.set(`${path.resolve(unitDir)}\0${profileKeyOf(profile)}`, { reason: text, at: now })
    pruneStopReasons(now)
  }

  function lookupStopReason(
    unitDir: string,
    profile?: { provider: string; modelId?: string; dimension?: number },
  ): string | undefined {
    pruneStopReasons()
    if (!profile) return undefined
    return stopReasons.get(`${path.resolve(unitDir)}\0${profileKeyOf(profile)}`)?.reason
  }

  function notifyFleetListeners(hit: Cache) {
    for (const listener of Array.from(hit.fleetListeners ?? [])) {
      try {
        listener()
      } catch (err) {
        log.warn("fleet unit listener failed", { err })
      }
    }
  }

  function setCacheStatus(box: { status: Status }, hit: Cache, next: Status) {
    box.status = next
    notifyFleetListeners(hit)
    if (hit.retireWhenIdle && next.state !== "In Progress") {
      queueMicrotask(() => {
        void maybeRetireFleetUnit(hit, "Cancelled fleet indexing")
      })
    }
  }

  function isLiveUnitDirInUse(
    targetUnitDir: string,
    opts?: {
      excludeKey?: string
      profile?: { provider?: string; modelId?: string; dimension?: number }
    },
  ): boolean {
    const target = path.resolve(targetUnitDir)
    for (const u of units.values()) {
      if (u.disposed) continue
      if (opts?.excludeKey && u.key === opts.excludeKey) continue
      if (u.entry?.current().state === "Disabled") continue
      if (path.resolve(u.unitDir) !== target) continue
      const p = opts?.profile
      if (p?.provider && u.profile) {
        if (u.profile.provider !== p.provider) continue
        if (p.modelId && u.profile.modelId && u.profile.modelId !== p.modelId) continue
        if (p.dimension && u.profile.dimension && u.profile.dimension !== p.dimension) continue
      }
      return true
    }
    return false
  }

  function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    const gate = Promise.withResolvers<T>()
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort)
      gate.reject(signal.reason ?? new Error("Indexing operation aborted."))
    }
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        gate.resolve(value)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        gate.reject(err)
      },
    )
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()
    return gate.promise
  }

  function unrefTimer<T extends { unref?: () => void }>(timer: T): T {
    timer.unref?.()
    return timer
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

  function aggregateStatuses(statuses: Status[], folderCount: number): Status {
    if (statuses.length === 0) return disabledIndexingStatus()
    if (statuses.length === 1 && folderCount <= 1) return statuses[0]!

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
    const bootProfile = hit.profile ?? {
      provider: resolved.embedderProvider,
      modelId: resolved.modelId ?? "",
      dimension: resolved.modelDimension ?? 0,
    }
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
      setStopReason(hit.unitDir, bootProfile, err)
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
      setCacheStatus(box, hit, next)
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
      setStopReason(hit.unitDir, bootProfile, err)
      log.error("project indexing worker failed", { err, workspacePath: dir })
      status(failed(err))
    })
    track(hit, base)
    await report()

    if (hit.disposed) return base

    if (!cfgInput.enabled) {
      setCacheStatus(box, hit, disabledIndexingStatus())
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
              isTargetInUse: (targetUnitDir, p) =>
                isLiveUnitDirInUse(targetUnitDir, { excludeKey: hit.key, profile: p ?? sliceProfile }),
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
        if (!hit.managed?.problem) setCacheStatus(box, hit, initialized)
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
      setStopReason(hit.unitDir, bootProfile, err)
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
    notifyFleetListeners(hit)
    hit.controller.abort()
    clearTimeout(hit.managed?.timer)
    clearTimeout(hit.retryTimer)
    hit.retryTimer = undefined
    await hit.slicing?.catch(() => undefined)
    await hit.entry?.dispose()
  }

  async function maybeRetireFleetUnit(hit: Cache, reason: string): Promise<boolean> {
    if (hit.disposed || hit.isDefault || hit.isDefaultConfig) return false
    if (hit.fleetLeases?.size) return false
    if (unitReferencedByFreshScope(hit.key)) return false
    const cur = hit.entry?.current()
    if (cur?.state === "In Progress") return false
    if (reason && cur?.state !== "Complete") setStopReason(hit.unitDir, hit.profile, reason)
    hit.retireWhenIdle = undefined
    if (units.get(hit.key) === hit) {
      units.delete(hit.key)
      unlinkUnit(hit.workspaceDir, hit.key)
      unitWatcherDemands.delete(hit.key)
    }
    try {
      await retire(hit)
    } catch (err) {
      log.warn("fleet unit retire failed", { err, workspacePath: hit.unitDir })
    }
    return true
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
      if (item.fleetLeases?.size) continue
      // Still booting or mid-scan: never interrupt.
      if (!item.entry || item.entry.current().state === "In Progress") continue
      // Some tab asked for this unit recently: keep it, however many units that adds up to.
      if (unitReferencedByFreshScope(key, now)) continue
      if (now - item.lastUsedAt > IDLE_EVICT_MS) {
        if (item.entry.current().state !== "Complete") setStopReason(item.unitDir, item.profile, "Idle unit eviction")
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
        if (victim.entry?.current().state !== "Complete")
          setStopReason(victim.unitDir, victim.profile, "Idle unit eviction")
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
    const prev = units.get(spec.key)
    if (prev && !prev.disposed) {
      const r = retire(prev)
      retiring = retiring ? Promise.all([retiring, r]).then(() => undefined) : r
    }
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
          setStopReason(next.unitDir, next.profile, err)
          notifyFleetListeners(next)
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
    const resolvedProfile = resolveEmbeddingProfile(
      effective.resolved.embedderProvider,
      effective.resolved.modelId,
      effective.resolved.modelDimension,
    )

    const planned = folderSpecs.map((spec) => ({
      spec,
      key: unitStorageKey({
        unitDir: spec.unitDir,
        ancestorRoot: spec.ancestorRoot,
        baseline: spec.baseline,
        consented: effective.consented,
        hasPlugin: effective.hasPlugin,
        managed: effective.managed,
        resolved: effective.resolved,
      }),
    }))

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
      const unitFingerprint = unitFingerprintFor(spec, effective, effectiveResolved)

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
    const resolvedDir = path.resolve(dir)
    const canonical = canonicalRootOf(dir)
    for (const [mapKey, entry] of Array.from(fleetCoordinators.entries())) {
      if (entry.canonicalRoot !== canonical && path.resolve(entry.workspaceDir) !== resolvedDir) continue
      fleetCoordinators.delete(mapKey)
      try {
        await entry.coordinator.dispose()
      } catch (err) {
        log.warn("failed to dispose indexing fleet coordinator", { err, workspacePath: dir })
      }
    }
    const keys = new Set<string>(workspaceUnits.get(dir) ?? [])
    for (const u of units.values()) {
      if (path.resolve(u.workspaceDir) === resolvedDir) keys.add(u.key)
    }
    workspaceUnits.delete(dir)
    defaultUnitKey.delete(dir)
    projects.delete(dir)
    clearWorkspaceScopes(dir)
    for (const key of keys) {
      const existing = units.get(key)
      unitWatcherDemands.delete(key)
      if (existing) {
        units.delete(key)
        notifyFleetListeners(existing)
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

  async function resolveOverrideForCollection(
    instance: InstanceContext,
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
  ): Promise<SessionIndexingOverride | null> {
    return inlineOverride !== undefined
      ? parseSessionIndexing(inlineOverride)
      : sessionID
        ? await AppRuntime.runPromise(
            resolveSessionIndexing(sessionID).pipe(Effect.provideService(InstanceRef, instance)),
          ).catch((err) => {
            log.warn("resolve session indexing override failed", { sessionID, err })
            return null
          })
        : null
  }

  function canFederateScope(
    effective: Awaited<ReturnType<typeof resolveEffectiveConfig>>,
    override: SessionIndexingOverride | null,
  ): boolean {
    return (
      effective.resolved.enabled &&
      override?.enabled !== false &&
      (effective.consented || override?.enabled === true) &&
      (effective.resolved.vectorStoreProvider ?? "lancedb") === "lancedb" &&
      !effective.managed &&
      !effective.baseline &&
      effective.resolved.embedderProvider !== "kilo"
    )
  }

  function makeFederationSearcher(
    instance: InstanceContext,
    effective: Awaited<ReturnType<typeof resolveEffectiveConfig>>,
    root: string,
    profile: { provider: EmbedderProvider; modelId: string; dimension: number },
  ): {
    cfg: ReturnType<CodeIndexConfigManager["getConfig"]> & { searchMinScore: number; searchMaxResults: number }
    deps: FederationDeps
  } {
    const configManager = new CodeIndexConfigManager(effective.resolved, effective.managed)
    const cache = new CacheManager(root, instance.directory, profile)
    const factory = new CodeIndexServiceFactory(configManager, instance.directory, cache, root)
    const embedder = factory.createEmbedder()
    const rawCfg = configManager.getConfig()
    return {
      cfg: {
        ...rawCfg,
        searchMinScore: rawCfg.searchMinScore ?? DEFAULT_SEARCH_MIN_SCORE,
        searchMaxResults: rawCfg.searchMaxResults ?? DEFAULT_SEARCH_LIMIT,
      },
      deps: {
        embed: async (q) => (await embedder.createEmbeddings([q])).embeddings[0],
        searchVector: (input, opts) => IndexingWorker.searchVector(input, opts),
      },
    }
  }

  function constituentRelPaths(
    col: VectorDatabaseCollection,
    rows: VectorDatabaseInfo[],
    workspaceDir: string,
  ): string[] {
    const set = new Set<string>()
    for (const row of rows) {
      const rel = relPosixOf(workspaceDir, path.resolve(row.workspacePath))
      if (rel) set.add(rel)
    }
    if (!col.sourceIds?.length && col.includePaths.length > 0) {
      for (const u of resolveSubfolderUnits(workspaceDir, col.includePaths).units) {
        if (u.relPath.length > 0) set.add(u.relPath)
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }

  function toUnitPlans(
    rows: VectorDatabaseInfo[],
    workspaceDir: string,
    directoryPrefix: string | undefined,
    maxResults: number,
    profile: { provider: EmbedderProvider; modelId: string; dimension: number },
  ): StorePlan[] {
    const out: StorePlan[] = []
    for (const row of rows) {
      const rel = relPosixOf(workspaceDir, path.resolve(row.workspacePath))
      if (!rel || !row.dbPath) continue
      const mapped = mapPrefixToUnit(directoryPrefix, rel)
      if (!mapped.match) continue
      out.push({
        dbPath: row.dbPath,
        unitDir: path.resolve(row.workspacePath),
        relPath: rel,
        kind: "folder",
        complete: row.complete,
        maxResults: Math.min(Math.max(maxResults * 2, 30), 120),
        ...(mapped.prefix ? { mappedPrefix: mapped.prefix } : {}),
        profile,
      })
    }
    return out.sort((a, b) => a.relPath.localeCompare(b.relPath))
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

    const virtualOverride = await resolveOverrideForCollection(instance, sessionID, inlineOverride)
    if (virtualOverride?.collectionId && virtualOverride.enabled !== false) {
      const root = path.join(Global.Path.state, "indexing")
      const col = (await readCollections(root)).find(
        (c) => c.id === virtualOverride.collectionId && c.kind === "virtual",
      )
      if (!col) return disabledIndexingStatus("Collection not found.")
      const effective = await resolveEffectiveConfig(
        instance,
        virtualOverride,
        instance.directory,
        undefined,
        "",
        sessionID,
        undefined,
        opts?.readOnly === true,
      )
      const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      const workspaceDir = path.resolve(instance.directory)
      const discovered = await discoverVectorDatabases({
        cacheDirectory: root,
        lancedbDirectory: lancedbDir,
        workspacePath: workspaceDir,
        runningUnitPaths: runningUnitPathSet(),
      })
      const members = planMembers({ col, discovered, workspaceDir, lancedbDir })
      const dirs = constituentRelPaths(col, members.rows, workspaceDir).map((rel) => path.resolve(workspaceDir, rel))
      const dirSet = new Set(dirs)
      const profile = { provider: col.provider, modelId: col.modelId, dimension: col.dimension }
      const live = [...units.values()].filter(
        (u) =>
          !u.disposed &&
          dirSet.has(path.resolve(u.unitDir)) &&
          cacheMatchesProfile(u, profile) &&
          u.entry?.current().state !== "Disabled",
      )
      const statuses = dirs.map((dir) => {
        const u = live.find((item) => path.resolve(item.unitDir) === dir)
        if (u) return u.entry?.current() ?? pending()
        const row = members.rows.find((m) => path.resolve(m.workspacePath) === dir)
        return row ? nonLiveStatusParts(row).status : disabledIndexingStatus("Not indexed yet.")
      })
      return aggregateStatuses(statuses, Math.max(dirs.length, 1))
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
    const override =
      inlineOverride !== undefined
        ? parseSessionIndexing(inlineOverride)
        : sessionID
          ? await AppRuntime.runPromise(
              resolveSessionIndexing(sessionID).pipe(Effect.provideService(InstanceRef, instance)),
            ).catch(() => null)
          : null
    const effective = await resolveEffectiveConfig(
      instance,
      override,
      undefined,
      undefined,
      undefined,
      sessionID,
      undefined,
      false,
    )
    const canFleetRescan =
      !override?.collectionId &&
      (effective.resolved.vectorStoreProvider ?? "lancedb") === "lancedb" &&
      !effective.baseline &&
      effective.resolved.enabled &&
      (effective.consented || override?.enabled === true)
    const normalizedPaths = normalizeIncludePaths(effective.resolved.includePaths) ?? []
    const workspaceDir = path.resolve(instance.directory)
    const root = path.join(Global.Path.state, "indexing")
    const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")

    if (override?.collectionId && override.enabled !== false) {
      const col = (await readCollections(root)).find((c) => c.id === override.collectionId && c.kind === "virtual")
      if (!col) return disabledIndexingStatus("Collection not found.")
      const discovered = await discoverVectorDatabases({
        cacheDirectory: root,
        lancedbDirectory: lancedbDir,
        workspacePath: workspaceDir,
        runningUnitPaths: runningUnitPathSet(),
      })
      const members = planMembers({ col, discovered, workspaceDir, lancedbDir })
      const relPaths = constituentRelPaths(col, members.rows, workspaceDir)
      const profile = resolveEmbeddingProfile(col.provider, col.modelId, col.dimension) ?? {
        provider: col.provider,
        modelId: col.modelId,
        dimension: col.dimension,
      }
      const targets = relPaths
        .map((relPath) =>
          buildFleetTarget({
            workspaceRoot: workspaceDir,
            relPath,
            profile,
            lancedbDir,
            cacheDirectory: root,
            baseline: effective.baseline,
          }),
        )
        .filter((t) => t.relPath.length > 0 && !t.isRootFallback)
      if (targets.length === 0) {
        return disabledIndexingStatus("No workspace folders found to rescan for this collection.")
      }
      const coordinator = getOrCreateFleetCoordinator({
        instance,
        workspaceDir,
        storageRoot: root,
        lancedbDir,
        profile,
        baseline: effective.baseline,
        autoMaintenance: false,
      })
      const job = await coordinator.startJob({
        action: "rescan",
        trigger: "manual",
        targets,
        priorityPaths: relPaths,
        includeRootFallback: false,
      })
      return {
        state: "In Progress",
        message: `Queued rescan for ${job.totalFolders} folders.`,
        processedFiles: 0,
        totalFiles: 0,
        percent: 0,
      }
    }

    if (canFleetRescan && normalizedPaths.length === 0) {
      const profile = resolveEmbeddingProfile(
        effective.resolved.embedderProvider,
        effective.resolved.modelId,
        effective.resolved.modelDimension,
      )
      if (profile) {
        const folderTargets = await catalogFolderTargets({
          workspaceDir,
          storageRoot: root,
          lancedbDir,
          profile,
          baseline: effective.baseline,
        })
        if (folderTargets.length > 0) {
          const rootTarget = buildFleetTarget({
            workspaceRoot: workspaceDir,
            relPath: "",
            profile,
            lancedbDir,
            cacheDirectory: root,
            baseline: effective.baseline,
          })
          const coordinator = getOrCreateFleetCoordinator({
            instance,
            workspaceDir,
            storageRoot: root,
            lancedbDir,
            profile,
            baseline: effective.baseline,
            autoMaintenance: true,
          })
          const job = await coordinator.startJob({
            action: "index",
            trigger: "manual",
            targets: [...folderTargets, rootTarget],
            priorityPaths: activeSessionRelPaths(workspaceDir),
            includeRootFallback: true,
          })
          return {
            state: "In Progress",
            message: `Queued folder indexing for ${job.totalFolders} folders (root fallback queued last).`,
            processedFiles: 0,
            totalFiles: 0,
            percent: 0,
          }
        }
      }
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
    const resultStatus = aggregateStatuses(statuses, caches.length)
    if (canFleetRescan && normalizedPaths.length > 0) {
      void startFleetBackgroundIndex({
        instance,
        workspaceDir,
        storageRoot: root,
        lancedbDir,
        effective,
        priorityPaths: normalizedPaths,
      }).catch((err) => log.warn("background folder index enqueue failed", { err }))
    }
    return resultStatus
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

  export async function available(
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
  ): Promise<boolean> {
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
      )
      const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      return pathExists(path.join(lancedbDir, physical.collection.dbName!))
    }
    const override = await resolveOverrideForCollection(instance, sessionID, inlineOverride)
    if (override?.collectionId && override.enabled !== false) {
      const root = path.join(Global.Path.state, "indexing")
      const col = (await readCollections(root)).find((c) => c.id === override.collectionId && c.kind === "virtual")
      if (!col) return false
      const effective = await resolveEffectiveConfig(
        instance,
        override,
        instance.directory,
        undefined,
        "",
        sessionID,
        undefined,
        true,
      )
      const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      const workspaceDir = path.resolve(instance.directory)
      const discovered = await discoverVectorDatabases({
        cacheDirectory: root,
        lancedbDirectory: lancedbDir,
        workspacePath: workspaceDir,
        runningUnitPaths: runningUnitPathSet(),
      })
      const members = planMembers({ col, discovered, workspaceDir, lancedbDir })
      const present = members.rows.filter((m) => Boolean(m.dbPath) && existsSync(m.dbPath!))
      return present.length > 0 && present.reduce((sum, m) => sum + (m.chunkCount ?? 0), 0) > 0
    }
    const { caches } = await resolveTargets(sessionID, inlineOverride)
    if (caches.length === 0) return false
    const entries = await Promise.all(caches.map((item) => item.ready))
    for (const entry of entries) entry.scope(WorkspaceContext.workspaceID)
    return entries.some((entry) => entry.initialized && entry.current().state !== "Disabled")
  }

  export async function search(
    query: string,
    directoryPrefix?: string,
    sessionID?: string,
    inlineOverride?: SessionIndexingOverride | null,
  ): Promise<VectorStoreSearchResult[]> {
    const instance = Instance.current
    const physical = await resolvePhysicalCollectionOverride(instance, sessionID, inlineOverride)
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

    const override = await resolveOverrideForCollection(instance, sessionID, inlineOverride)
    if (override?.collectionId && override.enabled !== false) {
      const root = path.join(Global.Path.state, "indexing")
      const col = (await readCollections(root)).find((c) => c.id === override.collectionId && c.kind === "virtual")
      if (!col) return []
      const colOverride: SessionIndexingOverride = {
        ...override,
        collectionId: undefined,
        enabled: true,
        provider: col.provider,
        model: col.modelId,
        dimension: col.dimension,
        includePaths: col.includePaths.length > 0 ? col.includePaths : null,
      }
      const colEffective = await resolveEffectiveConfig(
        instance,
        colOverride,
        instance.directory,
        undefined,
        "",
        sessionID,
      )
      const colLancedbDir = colEffective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
      const workspaceDir = path.resolve(instance.directory)
      const discovered = await discoverVectorDatabases({
        cacheDirectory: root,
        lancedbDirectory: colLancedbDir,
        workspacePath: workspaceDir,
        runningUnitPaths: runningUnitPathSet(),
      })
      const members = planMembers({ col, discovered, workspaceDir, lancedbDir: colLancedbDir })
      const profile = { provider: col.provider, modelId: col.modelId, dimension: col.dimension }
      const colCanFed =
        colEffective.resolved.enabled &&
        (colEffective.consented || override?.enabled === true) &&
        (colEffective.resolved.vectorStoreProvider ?? "lancedb") === "lancedb" &&
        !colEffective.managed &&
        !colEffective.baseline &&
        col.provider !== "kilo"
      if (colCanFed) {
        if (members.rows.length === 0) return []
        await LanceDBRuntime.ensure("lancedb")
        const { cfg, deps } = makeFederationSearcher(instance, colEffective, root, profile)
        const stores = toUnitPlans(members.rows, workspaceDir, directoryPrefix, cfg.searchMaxResults, profile)
        return await searchStores(
          query,
          {
            stores,
            minScore: cfg.searchMinScore,
            maxResults: cfg.searchMaxResults,
            fileExtensions: cfg.fileExtensions,
            ...(directoryPrefix ? { directoryPrefix } : {}),
          },
          deps,
        )
      }
      const memberRels = constituentRelPaths(col, members.rows, workspaceDir)
      if (
        memberRels.length === 0 ||
        !colEffective.resolved.enabled ||
        (!colEffective.consented && override?.enabled !== true)
      ) {
        return []
      }
      const { caches, maxResults } = await resolveTargets(
        sessionID,
        {
          ...override,
          collectionId: undefined,
          includePaths: memberRels,
          enabled: true,
          provider: col.provider,
          model: col.modelId,
          dimension: col.dimension,
        },
        { readOnly: true },
      )
      return searchCaches(caches, maxResults, query, directoryPrefix)
    }

    const effective = await resolveEffectiveConfig(instance, override, undefined, undefined, undefined, sessionID)
    const rawInlineInclude = Array.isArray(inlineOverride?.includePaths) ? inlineOverride.includePaths : undefined
    if (rawInlineInclude && rawInlineInclude.length > 0 && !normalizeIncludePaths(rawInlineInclude)?.length) {
      return []
    }
    const rawIncludePaths = override?.includePaths?.length ? override.includePaths : effective.resolved.includePaths

    if (canFederateScope(effective, override)) {
      const profile = resolveEmbeddingProfile(
        effective.resolved.embedderProvider,
        effective.resolved.modelId,
        effective.resolved.modelDimension,
      )
      if (profile) {
        const root = path.join(Global.Path.state, "indexing")
        const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
        const workspaceDir = path.resolve(instance.directory)
        const discovered = await discoverVectorDatabases({
          cacheDirectory: root,
          lancedbDirectory: lancedbDir,
          workspacePath: workspaceDir,
          runningUnitPaths: runningUnitPathSet(),
        }).catch((err) => {
          log.debug("federation discovery failed; falling back to legacy search", { err })
          return undefined
        })
        if (discovered) {
          const plan = planStores({
            discovered,
            workspaceDir,
            lancedbDir,
            profile,
            includePaths: rawIncludePaths ?? undefined,
            ...(directoryPrefix ? { directoryPrefix } : {}),
            maxResults: effective.resolved.searchMaxResults ?? DEFAULT_SEARCH_LIMIT,
          })
          if (plan.mode === "empty") return []
          if (plan.mode === "federate") {
            await LanceDBRuntime.ensure("lancedb")
            const { cfg, deps } = makeFederationSearcher(instance, effective, root, profile)
            return await searchStores(
              query,
              {
                stores: plan.stores,
                minScore: cfg.searchMinScore,
                maxResults: cfg.searchMaxResults,
                fileExtensions: cfg.fileExtensions,
                ...(plan.includePaths ? { includePaths: plan.includePaths } : {}),
                ...(directoryPrefix ? { directoryPrefix } : {}),
              },
              deps,
            )
          }
        }
      }
    }

    const { caches, maxResults } = await resolveTargets(sessionID, inlineOverride)
    return searchCaches(caches, maxResults, query, directoryPrefix)
  }

  async function searchCaches(
    caches: Cache[],
    maxResults: number,
    query: string,
    directoryPrefix?: string,
  ): Promise<VectorStoreSearchResult[]> {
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
    workerLoaded: boolean
    partialReason?: string
  }

  export type DatabaseActionType = "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete"

  export type FleetDatabaseActionInput = {
    action: "index" | "rescan" | "compact" | "prune" | "clean" | "cancel" | "pause"
    includePaths?: string[]
    priorityPaths?: string[]
    provider?: EmbedderProvider
    model?: string | null
    dimension?: number | null
    includeRootFallback?: boolean
    jobId?: string
  }

  type DatabaseListResult = {
    workspacePath: string
    lancedbDirectory: string
    totalDiskBytes: number
    workspaceDiskBytes: number
    snapshotDiskBytes: number
    externalDiskBytes: number
    reclaimableBytes: number
    databases: DatabaseEntry[]
    fleet: FleetJobSnapshot[]
    activeMaintenanceCount: number
    maintenance: MaintenanceQueueSnapshot
  }

  type FleetActionResult = { ok: boolean; message: string; job?: FleetJobSnapshot } & DatabaseListResult

  async function resolveStorageDirs(instance: InstanceContext) {
    const root = path.join(Global.Path.state, "indexing")
    const effective = await resolveEffectiveConfig(instance, null)
    const lancedbDir = effective.resolved.lancedbVectorStoreDirectory ?? path.join(root, "lancedb")
    await LanceDBRuntime.ensure("lancedb").catch(() => undefined)
    return { root, lancedbDir, effective }
  }

  function activeSessionRelPaths(workspaceDir: string): string[] {
    const now = Date.now()
    const rootDir = path.resolve(workspaceDir)
    const prefix = `${rootDir}\0`
    const rawPrefix = `${workspaceDir}\0`
    const out: string[] = []
    for (const [scopeKey, keys] of sessionUnitKeys) {
      if (!scopeKey.startsWith(prefix) && !scopeKey.startsWith(rawPrefix)) continue
      if (scopeKey.endsWith("\0__draft__") || scopeKey.endsWith("\0__default__")) continue
      if (now - (scopeLastSeen.get(scopeKey) ?? 0) >= IDLE_EVICT_MS) continue
      for (const key of keys) {
        const u = units.get(key)
        if (!u || u.disposed || !u.relPath || out.includes(u.relPath)) continue
        out.push(u.relPath)
      }
    }
    return out
  }

  function canonicalRootOf(dir: string): string {
    const resolved = path.resolve(dir)
    try {
      return realpathSync(resolved)
    } catch (err) {
      log.debug("canonical path realpath fallback", { dir: resolved, err })
      return resolved
    }
  }

  function runningUnitPathSet(): Set<string> {
    const out = new Set<string>()
    for (const u of units.values()) {
      if (!u.disposed && u.entry?.current().state === "In Progress") out.add(path.resolve(u.unitDir))
    }
    return out
  }

  function relPosixOf(workspaceDir: string, unitDir: string): string {
    const rel = path.relative(path.resolve(workspaceDir), path.resolve(unitDir)).replaceAll("\\", "/")
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) return ""
    return rel
  }

  function folderRelPathsFromDiscovery(discovered: VectorDatabaseInfo[], workspaceDir: string): string[] {
    const out: string[] = []
    for (const d of discovered) {
      if (d.kind !== "unit" || !d.inWorkspace || d.isWholeWorkspace) continue
      const rel = relPosixOf(workspaceDir, d.workspacePath)
      if (!rel || out.includes(rel)) continue
      out.push(rel)
    }
    return out
  }

  async function catalogFolderTargets(opts: {
    workspaceDir: string
    storageRoot: string
    lancedbDir: string
    profile: FleetProfile
    baseline?: string
  }): Promise<FleetTarget[]> {
    const discovered = await discoverVectorDatabases({
      cacheDirectory: opts.storageRoot,
      lancedbDirectory: opts.lancedbDir,
      workspacePath: opts.workspaceDir,
      runningUnitPaths: runningUnitPathSet(),
    })
    const { targets } = await enumerateFleetTargets({
      root: opts.workspaceDir,
      profile: opts.profile,
      lancedbDir: opts.lancedbDir,
      cacheDirectory: opts.storageRoot,
      extraRelPaths: folderRelPathsFromDiscovery(discovered, opts.workspaceDir),
      includeRootFallback: false,
      ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
    })
    return targets.filter((t) => t.relPath !== "" && !t.isRootFallback)
  }

  function fleetTargetFromDb(
    d: VectorDatabaseInfo,
    workspaceDir: string,
    profile: FleetProfile,
    lancedbDir: string,
    storageRoot: string,
  ): FleetTarget {
    const unitDir = path.resolve(d.workspacePath)
    const rel = relPosixOf(workspaceDir, unitDir) || (d.includePaths[0] ?? "")
    const built = buildFleetTarget({
      workspaceRoot: workspaceDir,
      relPath: rel,
      profile,
      lancedbDir,
      cacheDirectory: storageRoot,
    })
    return {
      ...built,
      ...(d.dbPath ? { dbPath: d.dbPath } : {}),
      ...(d.cachePath ? { cachePath: d.cachePath } : {}),
    }
  }

  type FleetCoordinatorEntry = {
    coordinator: ReturnType<typeof createIndexingFleet>
    workspaceDir: string
    canonicalRoot: string
    profile: FleetProfile
    lancedbDir: string
    storageRoot: string
    baseline?: string
  }

  const fleetCoordinators = new Map<string, FleetCoordinatorEntry>()
  const MAX_FLEET_ACTIVE_UNITS = 4
  const DEFAULT_FLEET_DEBOUNCE_MS = 500
  const DEFAULT_FLEET_SCAN_TIMEOUT_MS = 20 * 60_000
  const DEFAULT_FLEET_SLOT_WAIT_MS = 5_000
  let fleetDebounceMs = DEFAULT_FLEET_DEBOUNCE_MS
  let fleetScanTimeoutMs = DEFAULT_FLEET_SCAN_TIMEOUT_MS
  let fleetSlotWaitMs = DEFAULT_FLEET_SLOT_WAIT_MS

  function coordinatorsForWorkspace(workspaceDir: string): FleetCoordinatorEntry[] {
    const resolved = path.resolve(workspaceDir)
    const canonical = canonicalRootOf(resolved)
    return [...fleetCoordinators.values()].filter(
      (entry) => path.resolve(entry.workspaceDir) === resolved || entry.canonicalRoot === canonical,
    )
  }

  type FleetBridgeDeps = {
    instance: InstanceContext
    workspaceDir: string
    storageRoot: string
    lancedbDir: string
    baseline?: string
  }

  type FleetScanOpts = Parameters<FleetBridge["scan"]>[1]
  type FleetMaintainOpts = Parameters<FleetBridge["maintain"]>[1]
  type FleetMaintainOutput = Awaited<ReturnType<FleetBridge["maintain"]>>
  type ScanObservation = { state: string; message: string; timedOut?: boolean }

  function abortReasonText(signal: AbortSignal, fallback = "Indexing cancelled."): string {
    const reason: unknown = signal.reason
    if (reason instanceof Error && reason.message) return reason.message
    if (typeof reason === "string" && reason.trim()) return reason.trim()
    return fallback
  }

  function errorText(err: unknown): string {
    const raw = err instanceof Error ? err.message : typeof err === "string" ? err : sanitizeShortError(err, 300)
    return sanitizeShortError(raw, 300) || raw.slice(0, 300) || "Indexing error"
  }

  function timeoutText(ms: number): string {
    if (ms === DEFAULT_FLEET_SCAN_TIMEOUT_MS) return "Folder indexing timed out after 20m"
    return `Folder indexing timed out after ${Math.max(1, Math.round(ms / 1000))}s`
  }

  function withTimeoutAndAbort<T>(promise: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
    const ac = new AbortController()
    const timer = unrefTimer(
      setTimeout(
        () => ac.abort(new Error(`Rescan kickoff timed out after ${Math.max(1, Math.round(ms / 1000))}s`)),
        ms,
      ),
    )
    return withAbort(promise, AbortSignal.any([signal, ac.signal])).finally(() => {
      clearTimeout(timer)
    })
  }

  function countFleetLeasedUnits(): number {
    let count = 0
    for (const u of units.values()) {
      if (!u.disposed && (u.fleetLeases?.size ?? 0) > 0) count += 1
    }
    return count
  }

  async function waitForFleetUnitSlot(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return
    const gate = Promise.withResolvers<void>()
    const timer = unrefTimer(setTimeout(() => gate.resolve(), ms))
    const onAbort = () => gate.resolve()
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      await gate.promise
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
  }

  function releaseCancelledFleetUnit(hit: Cache, reason: string) {
    if (hit.disposed) return
    void IndexingWorker.cancelUnit(hit.key, { timeoutMs: 5_000 }).catch((err) =>
      log.warn("fleet cancelUnit request failed", { err }),
    )
    if (hit.isDefault || hit.isDefaultConfig || unitReferencedByFreshScope(hit.key)) return
    if (hit.entry?.current().state === "In Progress") {
      hit.retireWhenIdle = true
      return
    }
    void maybeRetireFleetUnit(hit, reason)
  }

  function observeFleetUnit(
    hit: Cache,
    opts: { signal: AbortSignal; onProgress?: FleetScanOpts["onProgress"] },
    timings: { debounceMs: number; scanTimeoutMs: number },
  ): Promise<ScanObservation> {
    const signal = opts.signal
    const gate = Promise.withResolvers<ScanObservation>()
    const obs = {
      entry: hit.entry,
      rescanReady: false,
      settled: false,
      lastProgress: "",
      debounceTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      pollTimer: undefined as ReturnType<typeof setInterval> | undefined,
      hardTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    }
    const currentStatus = (): Status | undefined => (hit.entry ?? obs.entry)?.current()
    const onFleetEvent = () => check()
    const onSignalAbort = () => check()
    const cleanup = () => {
      if (obs.debounceTimer) clearTimeout(obs.debounceTimer)
      obs.debounceTimer = undefined
      if (obs.pollTimer) clearInterval(obs.pollTimer)
      obs.pollTimer = undefined
      if (obs.hardTimer) clearTimeout(obs.hardTimer)
      obs.hardTimer = undefined
      signal.removeEventListener("abort", onSignalAbort)
      hit.fleetListeners?.delete(onFleetEvent)
    }
    const finish = (out: ScanObservation) => {
      if (obs.settled) return
      obs.settled = true
      cleanup()
      gate.resolve(out)
    }
    const report = (cur: Status) => {
      const key = `${cur.state}:${cur.processedFiles}:${cur.totalFiles}`
      if (key === obs.lastProgress) return
      obs.lastProgress = key
      try {
        opts.onProgress?.({ processedFiles: cur.processedFiles, totalFiles: cur.totalFiles, phase: "scan" })
      } catch (err) {
        log.warn("fleet scan onProgress failed", { err })
      }
    }
    function check() {
      if (obs.settled) return
      if (signal.aborted) {
        finish({ state: "Cancelled", message: abortReasonText(signal) })
        return
      }
      if (hit.disposed) {
        finish({ state: "Cancelled", message: "Indexing unit retired." })
        return
      }
      const cur = currentStatus()
      if (!cur) return
      report(cur)
      if (cur.state === "Disabled") {
        finish({ state: "Disabled", message: cur.message })
        return
      }
      if (!obs.rescanReady) return
      if (cur.state === "In Progress") {
        if (obs.debounceTimer) clearTimeout(obs.debounceTimer)
        obs.debounceTimer = undefined
        return
      }
      if (obs.debounceTimer) return
      obs.debounceTimer = unrefTimer(
        setTimeout(() => {
          obs.debounceTimer = undefined
          if (obs.settled) return
          const fresh = currentStatus()
          if (!fresh) return
          if (fresh.state === "In Progress") {
            check()
            return
          }
          finish({ state: fresh.state, message: fresh.message })
        }, timings.debounceMs),
      )
    }
    const kickoff = async () => {
      let entry: Entry
      try {
        entry = await withAbort(hit.promise, signal)
      } catch (err) {
        if (signal.aborted) finish({ state: "Cancelled", message: abortReasonText(signal) })
        else finish({ state: "Error", message: errorText(err) })
        return
      }
      obs.entry = entry
      if (signal.aborted) {
        finish({ state: "Cancelled", message: abortReasonText(signal) })
        return
      }
      if (obs.settled || hit.disposed) return
      const cur = currentStatus()
      if (!cur || cur.state === "Disabled") {
        finish({ state: "Disabled", message: cur?.message ?? "Indexing disabled." })
        return
      }
      if (!entry.engine || cur.state === "In Progress") {
        obs.rescanReady = true
        check()
        return
      }
      try {
        const work = Promise.resolve().then(() => (entry.rescan ? entry.rescan() : entry.current()))
        await withTimeoutAndAbort(work, signal, Math.min(120_000, timings.scanTimeoutMs))
      } catch (err) {
        if (signal.aborted) finish({ state: "Cancelled", message: abortReasonText(signal) })
        else if (!obs.settled) finish({ state: "Error", message: errorText(err) })
        return
      }
      if (obs.settled) return
      obs.rescanReady = true
      check()
    }

    hit.fleetListeners ??= new Set()
    hit.fleetListeners.add(onFleetEvent)
    obs.pollTimer = unrefTimer(setInterval(check, 250))
    signal.addEventListener("abort", onSignalAbort, { once: true })
    obs.hardTimer = unrefTimer(
      setTimeout(
        () => finish({ state: "Error", message: timeoutText(timings.scanTimeoutMs), timedOut: true }),
        timings.scanTimeoutMs,
      ),
    )
    void kickoff().catch((err) => {
      log.warn("fleet scan kickoff failed", { err })
      finish({ state: signal.aborted ? "Cancelled" : "Error", message: errorText(err) })
    })
    if (signal.aborted) check()
    return gate.promise.finally(() => {
      cleanup()
    })
  }

  function findReusableLiveUnit(
    key: string,
    unitDir: string,
    profile: { provider: EmbedderProvider; modelId?: string; dimension?: number },
  ): Cache | undefined {
    const direct = units.get(key)
    if (direct && !direct.disposed) return direct
    const dir = path.resolve(unitDir)
    return [...units.values()].find(
      (u) =>
        !u.disposed &&
        path.resolve(u.unitDir) === dir &&
        cacheMatchesProfile(u, profile) &&
        u.entry?.current().state !== "Disabled",
    )
  }

  async function findOrStartFleetUnit(
    deps: FleetBridgeDeps,
    target: FleetTarget,
    signal: AbortSignal,
    jobId: string,
  ): Promise<{ hit?: Cache; cancelled?: string; error?: string }> {
    const sessionOverride: SessionIndexingOverride = {
      enabled: true,
      provider: target.profile.provider,
      model: target.profile.modelId || undefined,
      dimension: target.profile.dimension > 0 ? target.profile.dimension : undefined,
      includePaths: target.relPath ? [target.relPath] : [],
      watcherMode: "manual",
    }
    const effective = await resolveEffectiveConfig(
      deps.instance,
      sessionOverride,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    )
    if (signal.aborted) return { cancelled: abortReasonText(signal) }
    const effectiveResolved: IndexingConfigInput =
      (effective.resolved.watcherMode ?? "live") === "manual"
        ? effective.resolved
        : { ...effective.resolved, watcherMode: "manual" }
    const unitBaselineRoot = effective.baseline ?? deps.baseline
    const specUnit = target.relPath
      ? resolveSubfolderUnits(deps.workspaceDir, [target.relPath], unitBaselineRoot).units.at(0)
      : resolveSubfolderUnits(deps.workspaceDir, undefined, unitBaselineRoot).units.at(0)
    if (target.relPath && !specUnit) {
      return { error: `Folder "${target.relPath}" was not found in this workspace.` }
    }
    const unitDir = specUnit?.unitDir ?? path.resolve(target.unitDir)
    const ancestorRoot = target.relPath ? (specUnit?.ancestorRoot ?? target.ancestorRoot) : undefined
    const baseline = specUnit ? specUnit.baseline : (target.baseline ?? unitBaselineRoot)
    const key = unitStorageKey({
      unitDir,
      ancestorRoot,
      baseline,
      consented: effective.consented,
      hasPlugin: effective.hasPlugin,
      managed: effective.managed,
      resolved: effectiveResolved,
    })
    const fingerprint = unitFingerprintFor({ unitDir, ancestorRoot, baseline }, effective, effectiveResolved)
    const spec: UnitSpec = {
      key,
      workspaceDir: deps.workspaceDir,
      unitDir,
      relPath: target.relPath,
      ancestorRoot,
      baseline,
      isDefault: false,
      isDefaultConfig: false,
      watcherMode: "manual",
      sessionOverride,
      openRouterProviderSort: effective.resolved.openRouterProviderSort,
      profile: target.profile,
      fingerprint,
    }
    const deadline = Date.now() + Math.max(0, fleetSlotWaitMs)
    for (;;) {
      if (signal.aborted) return { cancelled: abortReasonText(signal) }
      // Synchronous check-and-lease/start block: zero awaits between findReusableLiveUnit and lease/startUnit.
      const hit = findReusableLiveUnit(key, unitDir, target.profile)
      if (hit && (hit.fleetLeases?.size ?? 0) > 0) {
        hit.fleetLeases ??= new Set()
        hit.fleetLeases.add(jobId)
        hit.retireWhenIdle = undefined
        hit.lastUsedAt = Date.now()
        return { hit }
      }
      if (countFleetLeasedUnits() < MAX_FLEET_ACTIVE_UNITS) {
        if (hit) {
          hit.fleetLeases ??= new Set()
          hit.fleetLeases.add(jobId)
          hit.retireWhenIdle = undefined
          hit.lastUsedAt = Date.now()
          return { hit }
        }
        const created = startUnit(spec, deps.instance)
        created.fleetLeases = new Set([jobId])
        return { hit: created }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return { error: "Indexing capacity busy: too many active fleet units; try again shortly" }
      }
      await waitForFleetUnitSlot(Math.min(50, remaining), signal)
    }
  }

  async function fleetScanUnit(
    deps: FleetBridgeDeps,
    target: FleetTarget,
    opts: FleetScanOpts,
  ): Promise<{ state: string; message: string }> {
    if (opts.signal.aborted) return { state: "Cancelled", message: abortReasonText(opts.signal) }
    let found: { hit?: Cache; cancelled?: string; error?: string }
    try {
      found = await findOrStartFleetUnit(deps, target, opts.signal, opts.jobId)
    } catch (err) {
      if (opts.signal.aborted) return { state: "Cancelled", message: abortReasonText(opts.signal) }
      return { state: "Error", message: errorText(err) }
    }
    if (found.error) return { state: "Error", message: found.error }
    if (found.cancelled || !found.hit) return { state: "Cancelled", message: found.cancelled ?? "Indexing cancelled." }
    const hit = found.hit
    // Lease for opts.jobId was already acquired synchronously inside findOrStartFleetUnit.
    hit.retireWhenIdle = undefined
    hit.lastUsedAt = Date.now()
    let obs: ScanObservation | undefined
    try {
      obs = await observeFleetUnit(
        hit,
        { signal: opts.signal, onProgress: opts.onProgress },
        { debounceMs: fleetDebounceMs, scanTimeoutMs: fleetScanTimeoutMs },
      )
      if (obs.state === "Complete") invalidateVectorDatabaseCache(target.dbPath)
      if (obs.state === "Error") setStopReason(target.unitDir, target.profile, obs.message)
      return { state: obs.state, message: obs.message }
    } finally {
      hit.fleetLeases?.delete(opts.jobId)
      if (opts.signal.aborted || obs?.timedOut) {
        const reason = opts.signal.aborted
          ? abortReasonText(opts.signal)
          : (obs?.message ?? "Folder indexing timed out")
        if (opts.signal.aborted) setStopReason(target.unitDir, target.profile, reason)
        releaseCancelledFleetUnit(hit, reason)
      } else {
        void maybeRetireFleetUnit(hit, "")
      }
    }
  }

  function maintainPrecheckLive(unitDir: string, profile: FleetProfile): boolean {
    for (const u of units.values()) {
      if (u.disposed || path.resolve(u.unitDir) !== unitDir || !cacheMatchesProfile(u, profile)) continue
      if (u.entry?.current().state === "Disabled") continue
      return true
    }
    return false
  }

  const zeroMaint = (skipped?: FleetMaintainOutput["skipped"]): FleetMaintainOutput => ({
    ...(skipped ? { skipped } : {}),
    reclaimedBytes: 0,
    removedFiles: 0,
    removedChunks: 0,
  })

  async function measureDirSafe(dir: string): Promise<number> {
    try {
      return await measureDirectorySizeBytes(dir)
    } catch (err) {
      log.debug("measureDirectorySizeBytes failed", { dir, err })
      return 0
    }
  }

  function maintainPatch(kind: FleetMaintainOpts["kind"], reclaimed: number) {
    const ts = Date.now()
    if (kind === "prune") return { lastPrunedAt: ts, lastReclaimedBytes: reclaimed }
    if (kind === "compact") return { lastCompactedAt: ts, lastReclaimedBytes: reclaimed }
    return { lastPrunedAt: ts, lastCompactedAt: ts, lastReclaimedBytes: reclaimed }
  }

  async function fleetMaintainUnit(
    deps: FleetBridgeDeps,
    target: FleetTarget,
    opts: FleetMaintainOpts,
  ): Promise<FleetMaintainOutput> {
    if (opts.signal.aborted) return zeroMaint("cancelled")
    const unitDir = path.resolve(target.unitDir)
    const computedDb = path.join(deps.lancedbDir, computeLanceDBName(unitDir, target.profile))
    const dbPath = target.dbPath || computedDb
    const hasStore =
      (await pathExists(path.join(dbPath, "vector.lance"))) || (await pathExists(path.join(dbPath, "metadata.lance")))
    if (!hasStore && !maintainPrecheckLive(unitDir, target.profile)) return zeroMaint()
    if (opts.signal.aborted) return zeroMaint("cancelled")

    const candidateCache = path.join(deps.storageRoot, computeCacheFilename(unitDir, target.profile))
    const legacyCache = path.join(deps.storageRoot, computeCacheFilename(unitDir))
    const fallbackCache = (await pathExists(candidateCache))
      ? candidateCache
      : (await pathExists(legacyCache))
        ? legacyCache
        : candidateCache
    const cachePath = target.cachePath || fallbackCache
    const ancestorRoot = unitDir === path.resolve(deps.workspaceDir) ? undefined : path.resolve(deps.workspaceDir)

    const rpc = (prune: boolean, compact: boolean): Promise<MaintainResult> => {
      const mInput: MaintainInput = {
        operationId: `${opts.jobId}:${path.basename(unitDir)}:${randomUUID()}`,
        dbPath,
        unitDir,
        cachePath,
        prune,
        compact,
      }
      if (ancestorRoot !== undefined) mInput.ancestorRoot = ancestorRoot
      return IndexingWorker.maintainVector(mInput, { signal: opts.signal, timeoutMs: 15 * 60_000 })
    }

    try {
      const beforeBytes = await measureDirSafe(dbPath)
      let pruneRes: MaintainResult | undefined
      let compactRes: MaintainResult | undefined
      if (opts.kind === "prune" || opts.kind === "clean") {
        opts.onPhase?.("prune")
        pruneRes = await rpc(true, false)
        if (pruneRes.skipped) return zeroMaint(pruneRes.skipped)
        if (opts.kind === "clean" && !opts.signal.aborted) {
          opts.onPhase?.("compact")
          compactRes = await rpc(false, true)
        }
      } else {
        opts.onPhase?.("compact")
        compactRes = await rpc(false, true)
      }
      if (compactRes?.skipped) return zeroMaint(compactRes.skipped)
      if (opts.signal.aborted) return zeroMaint("cancelled")

      const afterBytes = await measureDirSafe(dbPath)
      const net = Math.max(0, beforeBytes - afterBytes)
      const rpcReclaimed =
        (pruneRes && !pruneRes.skipped ? Math.max(0, pruneRes.reclaimedBytes) : 0) +
        (compactRes && !compactRes.skipped ? Math.max(0, compactRes.reclaimedBytes) : 0)
      const reclaimedBytes = beforeBytes > 0 ? net : rpcReclaimed
      const removedFiles = pruneRes && !pruneRes.skipped ? pruneRes.removedFiles : 0
      const removedChunks = pruneRes && !pruneRes.skipped ? pruneRes.removedChunks : 0

      invalidateVectorDatabaseCache(dbPath)
      invalidateVectorDatabaseCache(cachePath)
      if (candidateCache !== cachePath) invalidateVectorDatabaseCache(candidateCache)
      await recordMaintenanceHistory(deps.storageRoot, dbPath, maintainPatch(opts.kind, reclaimedBytes))

      return { reclaimedBytes, removedFiles, removedChunks }
    } catch (err) {
      if (opts.signal.aborted) return zeroMaint("cancelled")
      throw err
    }
  }

  function makeFleetBridge(deps: FleetBridgeDeps): FleetBridge {
    return {
      scan: (target, opts) => fleetScanUnit(deps, target, opts),
      maintain: (target, opts) => fleetMaintainUnit(deps, target, opts),
    }
  }

  function getOrCreateFleetCoordinator(opts: {
    instance: InstanceContext
    workspaceDir: string
    storageRoot: string
    lancedbDir: string
    profile: FleetProfile
    baseline?: string
    autoMaintenance?: boolean
  }): ReturnType<typeof createIndexingFleet> {
    const workspaceDir = path.resolve(opts.workspaceDir)
    const canonicalRoot = canonicalRootOf(workspaceDir)
    const lancedbDir = path.resolve(opts.lancedbDir)
    const storageRoot = path.resolve(opts.storageRoot)
    const key = `${canonicalRoot}\0${profileKeyOf(opts.profile)}`
    const existing = fleetCoordinators.get(key)
    if (
      existing &&
      path.resolve(existing.lancedbDir) === lancedbDir &&
      path.resolve(existing.storageRoot) === storageRoot &&
      existing.baseline === opts.baseline
    ) {
      return existing.coordinator
    }
    if (existing) {
      fleetCoordinators.delete(key)
      void existing.coordinator
        .dispose()
        .catch((err) => log.warn("failed to dispose stale fleet coordinator", { err, workspaceDir }))
    }

    const rawBridge = makeFleetBridge({
      instance: opts.instance,
      workspaceDir,
      storageRoot,
      lancedbDir,
      ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
    })
    const bridge: FleetBridge = {
      scan: Instance.bind((target: FleetTarget, opts: FleetScanOpts) => rawBridge.scan(target, opts)),
      maintain: Instance.bind((target: FleetTarget, opts: FleetMaintainOpts) => rawBridge.maintain(target, opts)),
    }
    const profile = { ...opts.profile }
    const coordinator = createIndexingFleet({
      root: workspaceDir,
      profile,
      bridge,
      scanConcurrency: 1,
      maintenanceConcurrency: 1,
      autoMaintenance:
        opts.autoMaintenance === true ? { initialDelayMs: 300_000, intervalMs: 1_800_000 } : { enabled: false },
      onStopReason: (target, reason) => {
        setStopReason(target.unitDir, target.profile, reason)
      },
      listAutoMaintenanceTargets: Instance.bind(async () => {
        const discovered = await discoverVectorDatabases({
          cacheDirectory: storageRoot,
          lancedbDirectory: lancedbDir,
          workspacePath: workspaceDir,
          runningUnitPaths: runningUnitPathSet(),
        })
        return discovered
          .filter(
            (d) =>
              d.kind === "unit" &&
              d.inWorkspace &&
              !d.isWholeWorkspace &&
              Boolean(d.dbPath) &&
              path.resolve(d.workspacePath) !== workspaceDir &&
              d.provider === profile.provider &&
              d.modelId === profile.modelId &&
              d.dimension === profile.dimension,
          )
          .map((d) => fleetTargetFromDb(d, workspaceDir, profile, lancedbDir, storageRoot))
      }),
    })
    fleetCoordinators.set(key, {
      coordinator,
      workspaceDir,
      canonicalRoot,
      profile,
      lancedbDir,
      storageRoot,
      ...(opts.baseline !== undefined ? { baseline: opts.baseline } : {}),
    })
    return coordinator
  }

  function listFleetJobsFor(workspaceDir: string): FleetJobSnapshot[] {
    const all = coordinatorsForWorkspace(workspaceDir).flatMap((entry) => entry.coordinator.listJobs())
    const running = all.filter((job) => job.state === "running").sort((a, b) => b.startedAt - a.startedAt)
    const finished = all
      .filter((job) => job.state !== "running")
      .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
    return [...running, ...finished]
  }

  function getFleetSnapshotFor(workspaceDir: string): {
    fleet: FleetJobSnapshot[]
    activeMaintenanceCount: number
    maintenance: MaintenanceQueueSnapshot
  } {
    const entries = coordinatorsForWorkspace(workspaceDir)
    const snaps = entries.map((entry) => entry.coordinator.getMaintenanceSnapshot())
    const runningItems = snaps.flatMap((snap) => snap.items.filter((item) => item.state === "running"))
    const queuedItems = snaps.flatMap((snap) => snap.items.filter((item) => item.state === "queued"))
    const current = runningItems.at(0)?.dbPath
    return {
      fleet: listFleetJobsFor(workspaceDir),
      activeMaintenanceCount: entries.reduce((sum, entry) => sum + entry.coordinator.activeMaintenanceCount(), 0),
      maintenance: {
        queued: queuedItems.length,
        running: runningItems.length,
        ...(current !== undefined ? { current } : {}),
        items: [...runningItems, ...queuedItems],
      },
    }
  }

  export function listFleetJobs(): FleetJobSnapshot[] {
    return listFleetJobsFor(Instance.current.directory)
  }

  export function getFleetSnapshot(): {
    fleet: FleetJobSnapshot[]
    activeMaintenanceCount: number
    maintenance: MaintenanceQueueSnapshot
  } {
    return getFleetSnapshotFor(Instance.current.directory)
  }

  export function cancelFleetJobs(jobId?: string): { ok: boolean; cancelled: number; fleet: FleetJobSnapshot[] } {
    let cancelled = 0
    for (const entry of fleetCoordinators.values()) {
      cancelled += entry.coordinator.cancelJob(jobId).cancelled
    }
    const all = [...fleetCoordinators.values()].flatMap((entry) => entry.coordinator.listJobs())
    const running = all.filter((job) => job.state === "running").sort((a, b) => b.startedAt - a.startedAt)
    const finished = all
      .filter((job) => job.state !== "running")
      .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
    return { ok: true, cancelled, fleet: [...running, ...finished] }
  }

  export function setFleetTimingForTests(opts?: { debounceMs?: number; scanTimeoutMs?: number; slotWaitMs?: number }) {
    fleetDebounceMs =
      opts?.debounceMs !== undefined && opts.debounceMs >= 0 ? opts.debounceMs : DEFAULT_FLEET_DEBOUNCE_MS
    fleetScanTimeoutMs =
      opts?.scanTimeoutMs !== undefined && opts.scanTimeoutMs > 0 ? opts.scanTimeoutMs : DEFAULT_FLEET_SCAN_TIMEOUT_MS
    fleetSlotWaitMs =
      opts?.slotWaitMs !== undefined && opts.slotWaitMs >= 0 ? opts.slotWaitMs : DEFAULT_FLEET_SLOT_WAIT_MS
  }

  async function startFleetBackgroundIndex(opts: {
    instance: InstanceContext
    workspaceDir: string
    storageRoot: string
    lancedbDir: string
    effective: { baseline?: string; resolved: IndexingConfigInput }
    priorityPaths: string[]
  }): Promise<void> {
    const profile = resolveEmbeddingProfile(
      opts.effective.resolved.embedderProvider,
      opts.effective.resolved.modelId,
      opts.effective.resolved.modelDimension,
    )
    if (!profile) return
    const targets = await catalogFolderTargets({
      workspaceDir: opts.workspaceDir,
      storageRoot: opts.storageRoot,
      lancedbDir: opts.lancedbDir,
      profile,
      baseline: opts.effective.baseline,
    })
    if (targets.length === 0) return
    const coordinator = getOrCreateFleetCoordinator({
      instance: opts.instance,
      workspaceDir: opts.workspaceDir,
      storageRoot: opts.storageRoot,
      lancedbDir: opts.lancedbDir,
      profile,
      baseline: opts.effective.baseline,
      autoMaintenance: false,
    })
    await coordinator.startJob({
      action: "index",
      trigger: "auto",
      targets,
      priorityPaths: opts.priorityPaths,
      includeRootFallback: false,
    })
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

  type NonLiveRow = {
    workspacePath: string
    provider: EmbedderProvider
    modelId: string
    dimension: number
    complete: boolean
    chunkCount: number
    fileCount: number
    incompleteFiles?: number
    lastScanError?: string
  }

  type VirtualShape = {
    members: VectorDatabaseInfo[]
    constituentDirs: string[]
    targetDirs: Set<string>
  }

  function virtualShape(
    db: VectorDatabaseInfo,
    discovered: VectorDatabaseInfo[],
    collections: VectorDatabaseCollection[],
  ): VirtualShape {
    const col = collections.find((c) => c.id === db.id)
    const members = col ? resolveVirtualUnitMembers(col, discovered).filter((m) => m.kind === "unit") : []
    const memberDirs = [...new Set(members.map((m) => path.resolve(m.workspacePath)))]
    const constituentDirs =
      memberDirs.length > 0
        ? memberDirs
        : db.includePaths.length > 0
          ? resolveSubfolderUnits(db.workspacePath, db.includePaths).units.map((u) => path.resolve(u.unitDir))
          : []
    return { members, constituentDirs, targetDirs: new Set(constituentDirs) }
  }

  function nonLiveStatusParts(db: NonLiveRow): { status: Status; partialReason?: string } {
    if (db.complete) {
      return {
        status: {
          state: "Complete",
          message: `Indexed (${db.chunkCount.toLocaleString()} chunks)`,
          processedFiles: db.fileCount,
          totalFiles: db.fileCount,
          percent: 100,
        },
      }
    }
    if (db.chunkCount <= 0) return { status: disabledIndexingStatus("Not indexed yet.") }
    const profile = { provider: db.provider, modelId: db.modelId, dimension: db.dimension }
    const stopped = lookupStopReason(db.workspacePath, profile)
    const lastErr = db.lastScanError ? sanitizeShortError(db.lastScanError) : ""
    const incomplete = (db.incompleteFiles ?? 0) > 0
    return {
      status: {
        state: "Standby",
        message: incomplete
          ? `Partial index (${db.chunkCount.toLocaleString()} chunks, ${(db.incompleteFiles ?? 0).toLocaleString()} failed to embed, resumable)`
          : `Partial index (${db.chunkCount.toLocaleString()} chunks, resumable)`,
        processedFiles: db.fileCount,
        totalFiles: db.fileCount,
        percent: 0,
      },
      partialReason: stopped || lastErr || PARTIAL_DEFAULT_REASON,
    }
  }

  function nonLiveDbRowAt(
    dir: string,
    db: VectorDatabaseInfo,
    shape: VirtualShape,
    discovered: VectorDatabaseInfo[],
  ): VectorDatabaseInfo | undefined {
    const member = shape.members.find((m) => path.resolve(m.workspacePath) === dir)
    if (member) return member
    return discovered.find(
      (d) =>
        d.kind === "unit" &&
        path.resolve(d.workspacePath) === dir &&
        d.provider === db.provider &&
        d.modelId === db.modelId &&
        d.dimension === db.dimension,
    )
  }

  function liveVirtualEntry(
    db: VectorDatabaseInfo,
    live: Cache[],
    shape: VirtualShape,
    discovered: VectorDatabaseInfo[],
  ): DatabaseEntry {
    const statuses = shape.constituentDirs.map((dir) => {
      const u = live.find((item) => path.resolve(item.unitDir) === dir)
      if (u) return u.entry?.current() ?? pending()
      const row = nonLiveDbRowAt(dir, db, shape, discovered)
      return row ? nonLiveStatusParts(row).status : disabledIndexingStatus("Not indexed yet.")
    })
    const list = statuses.length > 0 ? statuses : live.map((u) => u.entry?.current() ?? pending())
    return {
      ...db,
      running: true,
      workerLoaded: true,
      watcherMode: live.at(0)?.watcherMode ?? db.watcherMode,
      status: aggregateStatuses(list, Math.max(shape.constituentDirs.length, 1)),
    }
  }

  function liveUnitEntry(db: VectorDatabaseInfo, live: Cache[], targetCount: number): DatabaseEntry {
    const status = aggregateStatuses(
      live.map((u) => u.entry?.current() ?? pending()),
      targetCount,
    )
    const partialReason =
      status.state !== "In Progress" && !db.complete && db.chunkCount > 0
        ? nonLiveStatusParts(db).partialReason
        : undefined
    return {
      ...db,
      running: true,
      workerLoaded: true,
      watcherMode: live.at(0)?.watcherMode ?? db.watcherMode,
      status,
      ...(partialReason ? { partialReason } : {}),
    }
  }

  async function databaseEntryFor(
    db: VectorDatabaseInfo,
    discovered: VectorDatabaseInfo[],
    collections: VectorDatabaseCollection[],
  ): Promise<DatabaseEntry> {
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
      return { ...db, running: false, workerLoaded: false, status }
    }
    const dir = path.resolve(db.workspacePath)
    const shape: VirtualShape =
      db.kind === "virtual"
        ? virtualShape(db, discovered, collections)
        : { members: [], constituentDirs: [dir], targetDirs: new Set([dir]) }
    const live = [...units.values()].filter((u) => {
      if (u.disposed || !shape.targetDirs.has(path.resolve(u.unitDir)) || !cacheMatchesProfile(u, db)) return false
      return u.entry?.current().state !== "Disabled"
    })
    if (live.length > 0) {
      if (db.kind === "virtual") return liveVirtualEntry(db, live, shape, discovered)
      return liveUnitEntry(db, live, shape.targetDirs.size)
    }
    const parts = nonLiveStatusParts(db)
    let partialReason = parts.partialReason
    if (db.kind === "virtual" && partialReason && shape.constituentDirs.length > 0) {
      const profile = { provider: db.provider, modelId: db.modelId, dimension: db.dimension }
      const constituentReason = shape.constituentDirs.map((d) => lookupStopReason(d, profile)).find(Boolean)
      if (constituentReason) partialReason = constituentReason
    }
    return {
      ...db,
      running: false,
      workerLoaded: false,
      status: parts.status,
      ...(partialReason ? { partialReason } : {}),
    }
  }

  function computeDatabaseTotals(databases: DatabaseEntry[]) {
    const byPath = new Map<string, DatabaseEntry>()
    for (const d of databases) {
      if (d.kind === "virtual") continue
      const key = path.resolve(d.dbPath ?? d.id)
      if (!byPath.has(key)) byPath.set(key, d)
    }
    let totalDiskBytes = 0
    let workspaceDiskBytes = 0
    let snapshotDiskBytes = 0
    let externalDiskBytes = 0
    let reclaimableBytes = 0
    for (const d of byPath.values()) {
      totalDiskBytes += d.diskBytes
      if (!d.inWorkspace) externalDiskBytes += d.diskBytes
      else if (d.kind === "physical") snapshotDiskBytes += d.diskBytes
      else workspaceDiskBytes += d.diskBytes
      if (d.kind === "unit" && d.inWorkspace) reclaimableBytes += d.reclaimableBytes ?? 0
    }
    return { totalDiskBytes, workspaceDiskBytes, snapshotDiskBytes, externalDiskBytes, reclaimableBytes }
  }

  export async function listDatabases(): Promise<DatabaseListResult> {
    const instance = Instance.current
    const workspaceDir = path.resolve(instance.directory)
    const { root, lancedbDir } = await resolveStorageDirs(instance)
    const discovered = await discoverVectorDatabases({
      cacheDirectory: root,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
      runningUnitPaths: runningUnitPathSet(),
    })
    const collections = discovered.some((d) => d.kind === "virtual") ? await readCollections(root) : []
    const databases = await Promise.all(discovered.map((db) => databaseEntryFor(db, discovered, collections)))
    const totals = computeDatabaseTotals(databases)
    const fleetSnap = getFleetSnapshotFor(workspaceDir)
    return {
      workspacePath: workspaceDir,
      lancedbDirectory: lancedbDir,
      ...totals,
      databases,
      fleet: fleetSnap.fleet,
      activeMaintenanceCount: fleetSnap.activeMaintenanceCount,
      maintenance: fleetSnap.maintenance,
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
  }): Promise<{ collection: VectorDatabaseCollection; message: string } & DatabaseListResult> {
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
          isTargetInUse: (targetUnitDir, p) => isLiveUnitDirInUse(targetUnitDir, { profile: p ?? profile }),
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
    return { ...listed, collection, message }
  }

  type DatabaseActionCtx = {
    instance: InstanceContext
    workspaceDir: string
    root: string
    lancedbDir: string
    target: VectorDatabaseInfo
    discovered: VectorDatabaseInfo[]
    targetUnitDirs: Set<string>
    targetProfile: { provider: EmbedderProvider; modelId: string; dimension: number }
    isRootUnit: boolean
  }

  function actionDone(
    listed: DatabaseListResult,
    ok: boolean,
    message: string,
    job?: FleetJobSnapshot,
  ): FleetActionResult {
    return { ...listed, ok, message, ...(job ? { job } : {}) }
  }

  function emptyFleetListing(): DatabaseListResult {
    let workspacePath = ""
    try {
      workspacePath = path.resolve(Instance.current.directory)
    } catch (err) {
      log.warn("fleet listing workspace path unavailable", { err })
    }
    return {
      workspacePath,
      lancedbDirectory: "",
      totalDiskBytes: 0,
      workspaceDiskBytes: 0,
      snapshotDiskBytes: 0,
      externalDiskBytes: 0,
      reclaimableBytes: 0,
      databases: [],
      fleet: [],
      activeMaintenanceCount: 0,
      maintenance: { queued: 0, running: 0, items: [] },
    }
  }

  function dbMatchesProfile(
    u: VectorDatabaseInfo,
    p: { provider: EmbedderProvider; modelId?: string; dimension?: number },
  ) {
    return (
      u.provider === p.provider &&
      (!p.modelId || !u.modelId || u.modelId === p.modelId) &&
      (!p.dimension || !u.dimension || u.dimension === p.dimension)
    )
  }

  async function actionTargetDirs(
    target: VectorDatabaseInfo,
    discovered: VectorDatabaseInfo[],
    root: string,
  ): Promise<Set<string>> {
    if (target.kind !== "virtual") return new Set([path.resolve(target.workspacePath)])
    const collections = await readCollections(root)
    return virtualShape(target, discovered, collections).targetDirs
  }

  async function pauseFleetDir(workspaceDir: string, dir: string) {
    for (const entry of coordinatorsForWorkspace(workspaceDir)) entry.coordinator.pauseTarget(dir)
  }

  async function runFanOutAction(ctx: DatabaseActionCtx, action: "start" | "rescan"): Promise<FleetActionResult> {
    const { target, workspaceDir } = ctx
    if (target.kind === "physical") {
      const listed = await listDatabases()
      return actionDone(listed, true, `"${target.name}" is a physical snapshot copy and does not run background scans.`)
    }
    const profileFields = {
      provider: target.provider,
      model: target.modelId || undefined,
      dimension: target.dimension > 0 ? target.dimension : undefined,
      includeRootFallback: false,
    }
    if (ctx.isRootUnit) {
      return fleetDatabaseAction({
        action: action === "rescan" ? "rescan" : "index",
        ...profileFields,
        priorityPaths: activeSessionRelPaths(workspaceDir),
      })
    }
    if (target.kind === "virtual") {
      const rels = [...new Set([...ctx.targetUnitDirs].map((dir) => relPosixOf(workspaceDir, dir)).filter(Boolean))]
      if (rels.length === 0) {
        const listed = await listDatabases()
        return actionDone(listed, false, "No workspace folders found to index for this target.")
      }
      return fleetDatabaseAction({
        action: action === "rescan" ? "rescan" : "index",
        ...profileFields,
        includePaths: rels,
        priorityPaths: activeSessionRelPaths(workspaceDir),
      })
    }
    const rel = relPosixOf(workspaceDir, target.workspacePath) || target.includePaths[0] || ""
    const includePaths = rel ? [rel] : target.includePaths.filter(Boolean)
    const res = await fleetDatabaseAction({
      action: action === "rescan" ? "rescan" : "index",
      ...profileFields,
      includePaths,
      priorityPaths: rel ? [rel] : [],
    })
    if (!res.ok || !res.job) return res
    return { ...res, message: `Queued ${action === "rescan" ? "rescan" : "indexing"} for "${target.name}" folder.` }
  }

  async function runPhysicalMaintenance(
    ctx: DatabaseActionCtx,
    action: "compact" | "prune",
  ): Promise<FleetActionResult> {
    const { target, root, workspaceDir } = ctx
    if (!target.dbPath) {
      const listed = await listDatabases()
      return actionDone(listed, false, `Database "${target.name}" has no on-disk store.`)
    }
    if (action === "compact") {
      const res = await compactVectorDatabase(target.dbPath, undefined, root)
      const listed = await listDatabases()
      return actionDone(
        listed,
        true,
        `Compacted "${target.name}" (${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}, reclaimed ${formatBytes(res.reclaimedBytes)}).`,
      )
    }
    const ancestorRoot = path.resolve(target.workspacePath) === workspaceDir ? undefined : workspaceDir
    const res = await pruneVectorDatabase({
      dbPath: target.dbPath,
      cachePath: target.cachePath,
      unitDir: target.workspacePath,
      ...(ancestorRoot !== undefined ? { ancestorRoot } : {}),
      cacheDirectory: root,
    })
    const listed = await listDatabases()
    return actionDone(
      listed,
      true,
      `Pruned "${target.name}": removed ${res.removedFiles} files (${res.removedChunks.toLocaleString()} chunks), reclaimed ${formatBytes(res.reclaimedBytes)}.`,
    )
  }

  async function runRootFolderMaintenance(
    ctx: DatabaseActionCtx,
    action: "compact" | "prune",
  ): Promise<FleetActionResult> {
    const res = await fleetDatabaseAction({
      action,
      provider: ctx.target.provider,
      model: ctx.target.modelId || undefined,
      dimension: ctx.target.dimension > 0 ? ctx.target.dimension : undefined,
      priorityPaths: activeSessionRelPaths(ctx.workspaceDir),
      includeRootFallback: false,
    })
    if (!res.ok) {
      return { ...res, message: `No folder databases exist to ${action} (root database unchanged).` }
    }
    if (res.job?.deduped || res.message === "All matching maintenance is already queued.") {
      return { ...res, message: "All matching maintenance is already queued." }
    }
    const count = res.job?.totalFolders ?? 0
    return {
      ...res,
      message: `Queued ${action} for ${count} folder database(s) (running in background; workers stay live).`,
    }
  }

  async function runUnitMaintenance(ctx: DatabaseActionCtx, action: "compact" | "prune"): Promise<FleetActionResult> {
    const { target, workspaceDir, root, lancedbDir } = ctx
    if (!target.dbPath) {
      const listed = await listDatabases()
      return actionDone(listed, false, `Database "${target.name}" has no on-disk store to ${action}.`)
    }
    const profile: FleetProfile = { provider: target.provider, modelId: target.modelId, dimension: target.dimension }
    const coordinator = getOrCreateFleetCoordinator({
      instance: ctx.instance,
      workspaceDir,
      storageRoot: root,
      lancedbDir,
      profile,
      autoMaintenance: false,
    })
    const ft = fleetTargetFromDb(target, workspaceDir, profile, lancedbDir, root)
    const rel = relPosixOf(workspaceDir, target.workspacePath)
    const priorityPaths = rel ? [rel] : []
    const job = await coordinator.startJob({
      action,
      trigger: "manual",
      targets: [ft],
      priorityPaths,
      includeRootFallback: false,
    })
    const listed = await listDatabases()
    return actionDone(
      listed,
      true,
      `Queued ${action} for "${target.name}" (running in background; workers stay live).`,
      job,
    )
  }

  async function runVirtualMaintenance(
    ctx: DatabaseActionCtx,
    action: "compact" | "prune",
  ): Promise<FleetActionResult> {
    const { target, workspaceDir, root, lancedbDir, discovered, targetUnitDirs, targetProfile } = ctx
    const rows = discovered.filter(
      (d) =>
        d.kind === "unit" &&
        d.inWorkspace &&
        !d.isWholeWorkspace &&
        Boolean(d.dbPath) &&
        targetUnitDirs.has(path.resolve(d.workspacePath)) &&
        dbMatchesProfile(d, targetProfile),
    )
    if (rows.length === 0) {
      const listed = await listDatabases()
      return actionDone(listed, false, `No folder databases exist to ${action} for "${target.name}".`)
    }
    const profile: FleetProfile = {
      provider: targetProfile.provider,
      modelId: targetProfile.modelId,
      dimension: targetProfile.dimension,
    }
    const coordinator = getOrCreateFleetCoordinator({
      instance: ctx.instance,
      workspaceDir,
      storageRoot: root,
      lancedbDir,
      profile,
      autoMaintenance: false,
    })
    const targets = rows.map((d) => fleetTargetFromDb(d, workspaceDir, profile, lancedbDir, root))
    const job = await coordinator.startJob({
      action,
      trigger: "manual",
      targets,
      priorityPaths: activeSessionRelPaths(workspaceDir),
      includeRootFallback: false,
    })
    const listed = await listDatabases()
    return actionDone(
      listed,
      true,
      `Queued ${action} for "${target.name}" (${targets.length} folder database${targets.length === 1 ? "" : "s"}, running in background; workers stay live).`,
      job,
    )
  }

  async function runCompactOrPrune(ctx: DatabaseActionCtx, action: "compact" | "prune"): Promise<FleetActionResult> {
    if (ctx.target.kind === "physical") return runPhysicalMaintenance(ctx, action)
    if (ctx.isRootUnit) return runRootFolderMaintenance(ctx, action)
    if (ctx.target.kind === "virtual") return runVirtualMaintenance(ctx, action)
    return runUnitMaintenance(ctx, action)
  }

  async function runPauseAction(ctx: DatabaseActionCtx): Promise<FleetActionResult> {
    for (const dir of ctx.targetUnitDirs) {
      setStopReason(dir, ctx.targetProfile, "Paused by user")
      await pauseFleetDir(ctx.workspaceDir, dir)
    }
    const toRetire: Cache[] = []
    for (const u of units.values()) {
      if (u.disposed || !ctx.targetUnitDirs.has(path.resolve(u.unitDir))) continue
      if (!cacheMatchesProfile(u, ctx.targetProfile)) continue
      if (unitReferencedByFreshScope(u.key)) continue
      toRetire.push(u)
    }
    for (const u of toRetire) {
      setStopReason(u.unitDir, u.profile ?? ctx.targetProfile, "Paused by user")
      if (units.get(u.key) === u) units.delete(u.key)
      unlinkUnit(u.workspaceDir, u.key)
      unitWatcherDemands.delete(u.key)
      u.retireWhenIdle = undefined
      try {
        await retire(u)
      } catch (err) {
        log.warn("pause retire failed", { err, workspacePath: u.unitDir })
      }
    }
    const message =
      toRetire.length > 0 ? `Paused indexing for "${ctx.target.name}".` : `"${ctx.target.name}" is already paused.`
    const listed = await listDatabases()
    return actionDone(listed, true, message)
  }

  async function runVirtualClearOrDelete(
    ctx: DatabaseActionCtx,
    action: "clear" | "delete",
  ): Promise<FleetActionResult> {
    if (action === "delete") {
      await removeCollection(ctx.root, ctx.target.id)
      const listed = await listDatabases()
      return actionDone(
        listed,
        true,
        `Removed virtual collection "${ctx.target.name}" (underlying folder databases kept intact).`,
      )
    }
    const unitDbs = ctx.discovered.filter(
      (d) =>
        d.kind === "unit" &&
        Boolean(d.dbPath) &&
        ctx.targetUnitDirs.has(path.resolve(d.workspacePath)) &&
        dbMatchesProfile(d, ctx.targetProfile),
    )
    if (ctx.targetUnitDirs.size > 0) {
      for (const dir of ctx.targetUnitDirs) await pauseFleetDir(ctx.workspaceDir, dir)
      await retireUnitsForDirs(ctx.targetUnitDirs, ctx.targetProfile)
    }
    for (const u of unitDbs) {
      await deleteVectorDatabaseFiles({ dbPath: u.dbPath, cachePath: u.cachePath })
    }
    const listed = await listDatabases()
    return actionDone(listed, true, `Cleared on-disk vectors for "${ctx.target.name}".`)
  }

  async function runPhysicalClearOrDelete(
    ctx: DatabaseActionCtx,
    action: "clear" | "delete",
  ): Promise<FleetActionResult> {
    await deleteVectorDatabaseFiles({ dbPath: ctx.target.dbPath, cachePath: ctx.target.cachePath })
    if (action === "delete") {
      await removeCollection(ctx.root, ctx.target.id)
      const listed = await listDatabases()
      return actionDone(listed, true, `Deleted physical snapshot "${ctx.target.name}".`)
    }
    const listed = await listDatabases()
    return actionDone(listed, true, `Cleared "${ctx.target.name}".`)
  }

  async function runUnitClearOrDelete(ctx: DatabaseActionCtx, action: "clear" | "delete"): Promise<FleetActionResult> {
    const dirs = ctx.isRootUnit ? new Set([ctx.workspaceDir]) : new Set([path.resolve(ctx.target.workspacePath)])
    for (const dir of dirs) await pauseFleetDir(ctx.workspaceDir, dir)
    await retireUnitsForDirs(dirs, ctx.targetProfile)
    await deleteVectorDatabaseFiles({ dbPath: ctx.target.dbPath, cachePath: ctx.target.cachePath })
    const listed = await listDatabases()
    const message =
      action === "clear" ? `Cleared "${ctx.target.name}".` : `Deleted vector database "${ctx.target.name}".`
    return actionDone(listed, true, message)
  }

  async function runClearOrDelete(ctx: DatabaseActionCtx, action: "clear" | "delete"): Promise<FleetActionResult> {
    if (ctx.target.kind === "virtual") return runVirtualClearOrDelete(ctx, action)
    if (ctx.target.kind === "physical") return runPhysicalClearOrDelete(ctx, action)
    return runUnitClearOrDelete(ctx, action)
  }

  export async function runDatabaseAction(input: {
    id: string
    action: DatabaseActionType
  }): Promise<FleetActionResult> {
    const instance = Instance.current
    const workspaceDir = path.resolve(instance.directory)
    const { root, lancedbDir } = await resolveStorageDirs(instance)
    const discovered = await discoverVectorDatabases({
      cacheDirectory: root,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
      runningUnitPaths: runningUnitPathSet(),
    })
    const target = discovered.find((d) => d.id === input.id)
    if (!target) {
      throw new Error(`Vector database "${input.id}" was not found.`)
    }
    if (input.action !== "pause" && !target.inWorkspace) {
      throw new Error(`Cannot ${input.action} vector database "${target.name}" outside the current workspace.`)
    }
    const targetProfile = { provider: target.provider, modelId: target.modelId, dimension: target.dimension }
    const ctx: DatabaseActionCtx = {
      instance,
      workspaceDir,
      root,
      lancedbDir,
      target,
      discovered,
      targetUnitDirs: await actionTargetDirs(target, discovered, root),
      targetProfile,
      isRootUnit:
        target.kind === "unit" &&
        target.inWorkspace &&
        path.resolve(target.workspacePath) === workspaceDir &&
        (target.isWholeWorkspace || target.includePaths.length === 0),
    }
    switch (input.action) {
      case "start":
      case "rescan":
        return runFanOutAction(ctx, input.action)
      case "compact":
      case "prune":
        return runCompactOrPrune(ctx, input.action)
      case "pause":
        return runPauseAction(ctx)
      case "clear":
      case "delete":
        return runClearOrDelete(ctx, input.action)
      default:
        return actionDone(await listDatabases(), false, "Unsupported database action.")
    }
  }

  function orderedUnique(items: readonly string[]): string[] {
    const out: string[] = []
    for (const item of items) {
      if (item && !out.includes(item)) out.push(item)
    }
    return out
  }

  function priorityRank(rel: string, priorityPaths: readonly string[]): number {
    const idx = priorityPaths.findIndex((p) => p === rel || rel.startsWith(`${p}/`) || p.startsWith(`${rel}/`))
    return idx === -1 ? priorityPaths.length : idx
  }

  type FleetActionCtx = {
    workspaceDir: string
    storageRoot: string
    lancedbDir: string
    baseline?: string
    profile: FleetProfile
    coordinator: ReturnType<typeof createIndexingFleet>
  }

  async function runFleetCancelPause(input: FleetDatabaseActionInput): Promise<FleetActionResult> {
    const workspaceDir = path.resolve(Instance.current.directory)
    const entries = coordinatorsForWorkspace(workspaceDir)
    let ok = entries.length > 0 || input.jobId === undefined
    let done = 0
    let message: string
    if (input.action === "cancel") {
      for (const entry of entries) {
        const res = entry.coordinator.cancelJob(input.jobId)
        if (!res.ok) ok = false
        done += res.cancelled
      }
      if (!ok) message = "Fleet job not found."
      else message = done > 0 ? "Cancelled remaining queue." : "No running fleet jobs to cancel."
    } else {
      const normalized = normalizeIncludePaths(input.includePaths)
      for (const entry of entries) {
        const res = entry.coordinator.pauseJob(input.jobId, normalized)
        if (!res.ok) ok = false
        done += res.paused
      }
      if (!ok) message = "Fleet job not found."
      else message = done > 0 ? "Paused remaining queue." : "No running fleet jobs to pause."
    }
    const listed = await listDatabases()
    return actionDone(listed, ok, message)
  }

  async function runFleetMaintenanceAction(
    action: "compact" | "prune" | "clean",
    input: FleetDatabaseActionInput,
    fctx: FleetActionCtx,
  ): Promise<FleetActionResult> {
    const { workspaceDir, storageRoot, lancedbDir, baseline, profile, coordinator } = fctx
    const normalized = normalizeIncludePaths(input.includePaths)
    if (input.includePaths && input.includePaths.length > 0 && (!normalized || normalized.length === 0)) {
      return actionDone(await listDatabases(), false, "No matching folders for the selected includePaths.")
    }
    const discovered = await discoverVectorDatabases({
      cacheDirectory: storageRoot,
      lancedbDirectory: lancedbDir,
      workspacePath: workspaceDir,
      runningUnitPaths: runningUnitPathSet(),
    })
    let rows = discovered.filter(
      (d) =>
        d.kind === "unit" &&
        d.inWorkspace &&
        !d.isWholeWorkspace &&
        Boolean(d.dbPath) &&
        path.resolve(d.workspacePath) !== workspaceDir &&
        d.provider === profile.provider &&
        d.modelId === profile.modelId &&
        d.dimension === profile.dimension,
    )
    const normalizedInc = normalized ?? []
    if (normalizedInc.length > 0) {
      const { units: specs } = resolveSubfolderUnits(workspaceDir, normalizedInc, baseline)
      const selected = specs.map((s) => s.relPath).filter(Boolean)
      rows = rows.filter((d) => {
        const dRel = relPosixOf(workspaceDir, d.workspacePath)
        if (!dRel) return false
        return selected.some((sel) => dRel === sel || dRel.startsWith(`${sel}/`) || sel.startsWith(`${dRel}/`))
      })
    }
    if (rows.length === 0) {
      const listed = await listDatabases()
      return actionDone(listed, false, `No matching folder databases to ${action}.`)
    }
    const priorityPaths = normalizeIncludePaths(input.priorityPaths) ?? []
    const targets = rows.map((d) => fleetTargetFromDb(d, workspaceDir, profile, lancedbDir, storageRoot))
    targets.sort(
      (a, b) =>
        priorityRank(a.relPath, priorityPaths) - priorityRank(b.relPath, priorityPaths) ||
        a.relPath.localeCompare(b.relPath),
    )
    const job = await coordinator.startJob({
      action,
      trigger: "manual",
      targets,
      priorityPaths,
      includeRootFallback: false,
    })
    const message =
      job.deduped || job.totalFolders === 0
        ? "All matching maintenance is already queued."
        : `Queued ${action} for ${job.totalFolders} folder database(s).`
    const listed = await listDatabases()
    return actionDone(listed, true, message, job)
  }

  async function runFleetIndexAction(
    action: "index" | "rescan",
    input: FleetDatabaseActionInput,
    fctx: FleetActionCtx,
  ): Promise<FleetActionResult> {
    const { workspaceDir, storageRoot, lancedbDir, baseline, profile, coordinator } = fctx
    const includeRootFallback = input.includeRootFallback === true
    const normalizedInc = normalizeIncludePaths(input.includePaths)
    if (input.includePaths && input.includePaths.length > 0 && (!normalizedInc || normalizedInc.length === 0)) {
      return actionDone(await listDatabases(), false, "No matching folders for the selected includePaths.")
    }
    const selected = normalizedInc ?? []
    const explicit = selected.length > 0
    let skipped: string[] = []
    let folderTargets: FleetTarget[]
    if (explicit) {
      const resolved = resolveSubfolderUnits(workspaceDir, selected, baseline)
      skipped = [...new Set(resolved.missing)]
      folderTargets = resolved.units
        .filter((s) => s.relPath.length > 0)
        .map((s) =>
          buildFleetTarget({
            workspaceRoot: workspaceDir,
            relPath: s.relPath,
            profile,
            lancedbDir,
            cacheDirectory: storageRoot,
            baseline,
          }),
        )
      if (folderTargets.length === 0) {
        const listed = await listDatabases()
        const suffix = skipped.length ? ` (${skipped.join(", ")})` : ""
        return actionDone(listed, false, `No matching folders exist for includePaths${suffix}.`)
      }
    } else {
      folderTargets = await catalogFolderTargets({
        workspaceDir,
        storageRoot,
        lancedbDir,
        profile,
        baseline,
      })
      if (folderTargets.length === 0 && !includeRootFallback) {
        const listed = await listDatabases()
        return actionDone(listed, true, "No workspace subfolders found to index (root database unchanged).")
      }
    }
    const inputPriority = normalizeIncludePaths(input.priorityPaths) ?? []
    const priorityPaths = orderedUnique([...inputPriority, ...activeSessionRelPaths(workspaceDir)])
    const allTargets = includeRootFallback
      ? [
          ...folderTargets,
          buildFleetTarget({
            workspaceRoot: workspaceDir,
            relPath: "",
            profile,
            lancedbDir,
            cacheDirectory: storageRoot,
            baseline,
          }),
        ]
      : folderTargets
    const job = await coordinator.startJob({
      action,
      trigger: "manual",
      targets: allTargets,
      priorityPaths,
      includeRootFallback,
    })
    const missingSuffix = skipped.length ? ` (${skipped.length} missing skipped)` : ""
    const rootSuffix = job.includeRootFallback ? " (root fallback queued last)" : ""
    const message = `Queued ${action === "index" ? "indexing" : "rescan"} for ${job.totalFolders} folders${missingSuffix}${rootSuffix}.`
    const listed = await listDatabases()
    return actionDone(listed, true, message, job)
  }

  export async function fleetDatabaseAction(input: FleetDatabaseActionInput): Promise<FleetActionResult> {
    let initial: DatabaseListResult | undefined
    try {
      initial = await listDatabases()
      if (input.action === "cancel" || input.action === "pause") return await runFleetCancelPause(input)
      const instance = Instance.current
      const workspaceDir = path.resolve(instance.directory)
      const { root: storageRoot, lancedbDir, effective } = await resolveStorageDirs(instance)
      const provider = input.provider ?? effective.resolved.embedderProvider
      const modelId = (input.model ?? effective.resolved.modelId ?? "").trim()
      const profile = resolveEmbeddingProfile(
        provider,
        modelId || undefined,
        input.dimension ?? effective.resolved.modelDimension,
      )
      if (!profile || profile.dimension <= 0) {
        const listed = await listDatabases()
        return actionDone(
          listed,
          false,
          `Cannot resolve embedding dimension for "${provider}/${modelId || "default"}". Set an explicit dimension.`,
        )
      }
      const normalizedInc = normalizeIncludePaths(input.includePaths)
      const invalidInc = Boolean(
        input.includePaths && input.includePaths.length > 0 && (!normalizedInc || normalizedInc.length === 0),
      )
      const autoMaintenance =
        (input.action === "index" || input.action === "rescan") && !invalidInc && (normalizedInc?.length ?? 0) === 0
      const coordinator = getOrCreateFleetCoordinator({
        instance,
        workspaceDir,
        storageRoot,
        lancedbDir,
        profile,
        baseline: effective.baseline,
        autoMaintenance,
      })
      const fctx: FleetActionCtx = {
        workspaceDir,
        storageRoot,
        lancedbDir,
        baseline: effective.baseline,
        profile,
        coordinator,
      }
      const action = input.action
      if (action === "compact" || action === "prune" || action === "clean") {
        return await runFleetMaintenanceAction(action, input, fctx)
      }
      return await runFleetIndexAction(action, input, fctx)
    } catch (err) {
      log.warn("fleetDatabaseAction failed", { err, action: input.action })
      const listed =
        (await listDatabases().catch((listErr) => {
          log.warn("listDatabases after fleet action error failed", { listErr })
          return initial ?? emptyFleetListing()
        })) ?? emptyFleetListing()
      const raw = err instanceof Error ? err.message : String(err)
      return actionDone(listed, false, sanitizeShortError(raw) || raw || "Fleet action failed")
    }
  }

  export async function mergeDatabases(input: {
    name: string
    sourceIds: string[]
    mode: "virtual" | "physical"
  }): Promise<{ collection: VectorDatabaseCollection; message: string } & DatabaseListResult> {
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

    return { ...listed, collection: result.collection, message }
  }
}
