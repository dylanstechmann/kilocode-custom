import { Schema } from "effect"
import z from "zod"
import type { IndexingConfigInput } from "./indexing/config-manager"
import {
  DEFAULT_SCANNER_CONCURRENCY,
  DEFAULT_VECTOR_STORE,
  MAX_SCANNER_CONCURRENCY,
  MAX_WATCHER_DEBOUNCE_MS,
  MIN_SCANNER_CONCURRENCY,
  MIN_WATCHER_DEBOUNCE_MS,
} from "./indexing/constants"
import type { EmbedderProvider } from "./indexing/interfaces/manager"
import { FILE_EXTENSION_PATTERN, normalizeFileExtensions } from "./file-extensions"

export {
  CODEBASE_INDEX_DEFAULTS,
  DEFAULT_MAX_SEARCH_RESULTS,
  DEFAULT_SCANNER_CONCURRENCY,
  DEFAULT_SEARCH_MIN_SCORE,
  DEFAULT_VECTOR_STORE,
  DEFAULT_WATCHER_DEBOUNCE_MS,
  MAX_SCANNER_CONCURRENCY,
  MAX_WATCHER_DEBOUNCE_MS,
  MIN_SCANNER_CONCURRENCY,
  MIN_WATCHER_DEBOUNCE_MS,
  type IndexingWatcherMode,
} from "./indexing/constants"
export { isFileExtension, normalizeFileExtensions, parseFileExtensions } from "./file-extensions"

/**
 * Normalizes workspace-relative subfolder paths for scoped indexing.
 * Rejects absolute paths and `..` escapes, deduplicates, collapses nested
 * children already covered by an ancestor entry, and sorts deterministically.
 */
export function normalizeIncludePaths(paths?: readonly string[] | null): string[] | undefined {
  if (!paths || paths.length === 0) return undefined
  const unique = new Set<string>()
  for (const raw of paths) {
    if (typeof raw !== "string") continue
    const posix = raw.trim().replaceAll("\\", "/")
    if (!posix) continue
    if (posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) continue
    const segments = posix.split("/").filter((seg) => seg.length > 0 && seg !== ".")
    if (segments.length === 0) continue
    if (segments.some((seg) => seg === "..")) continue
    unique.add(segments.join("/"))
  }
  if (unique.size === 0) return undefined
  const sorted = [...unique].sort((a, b) => a.localeCompare(b))
  const collapsed: string[] = []
  for (const item of sorted) {
    if (collapsed.some((parent) => item === parent || item.startsWith(`${parent}/`))) continue
    collapsed.push(item)
  }
  return collapsed.length > 0 ? collapsed : undefined
}

const providers = [
  "kilo",
  "openai",
  "ollama",
  "openai-compatible",
  "gemini",
  "mistral",
  "vercel-ai-gateway",
  "bedrock",
  "openrouter",
  "voyage",
] as const satisfies readonly EmbedderProvider[]
const stores = ["lancedb", "qdrant"] as const
const watcherModes = ["live", "manual"] as const

export const IndexingConfig = z
  .object({
    enabled: z.boolean().optional().describe("Enable codebase indexing"),
    provider: z.enum(providers).optional().describe("Embedding provider to use for codebase indexing"),
    model: z.string().nullable().optional().describe("Embedding model ID (uses provider default if omitted)"),
    dimension: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe("Override embedding vector dimension (auto-detected from model if omitted)"),
    vectorStore: z.enum(stores).optional().describe("Vector store backend (default: lancedb)"),
    kilo: z
      .object({
        apiKey: z.string().optional(),
        baseUrl: z.string().optional(),
        organizationId: z.string().optional(),
      })
      .strict()
      .optional()
      .describe("Kilo-hosted embedding provider options"),
    openai: z
      .object({ apiKey: z.string().optional() })
      .strict()
      .optional()
      .describe("OpenAI embedding provider options"),
    ollama: z
      .object({ baseUrl: z.string().optional() })
      .strict()
      .optional()
      .describe("Ollama embedding provider options"),
    "openai-compatible": z
      .object({
        baseUrl: z.string().optional(),
        apiKey: z.string().optional(),
      })
      .strict()
      .optional()
      .describe("OpenAI-compatible embedding provider options"),
    gemini: z
      .object({ apiKey: z.string().optional() })
      .strict()
      .optional()
      .describe("Gemini embedding provider options"),
    mistral: z
      .object({ apiKey: z.string().optional() })
      .strict()
      .optional()
      .describe("Mistral embedding provider options"),
    "vercel-ai-gateway": z
      .object({ apiKey: z.string().optional() })
      .strict()
      .optional()
      .describe("Vercel AI Gateway embedding provider options"),
    bedrock: z
      .object({
        region: z.string().optional(),
        profile: z.string().optional(),
      })
      .strict()
      .optional()
      .describe("AWS Bedrock embedding provider options"),
    openrouter: z
      .object({
        apiKey: z.string().optional(),
        specificProvider: z.string().optional(),
      })
      .strict()
      .optional()
      .describe("OpenRouter embedding provider options"),
    voyage: z
      .object({ apiKey: z.string().optional() })
      .strict()
      .optional()
      .describe("Voyage embedding provider options"),
    qdrant: z
      .object({
        url: z.string().optional(),
        apiKey: z.string().optional(),
      })
      .strict()
      .optional()
      .describe("Qdrant vector store connection options"),
    lancedb: z
      .object({ directory: z.string().optional() })
      .strict()
      .optional()
      .describe("LanceDB vector store options"),
    searchMinScore: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("Minimum similarity score for search results (default: 0.35)"),
    searchMaxResults: z.number().int().positive().optional().describe("Maximum number of search results (default: 30)"),
    embeddingBatchSize: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Number of code segments per embedding batch (default: 150)"),
    scannerMaxBatchRetries: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Maximum retry attempts for failed embedding batches (default: 5)"),
    scannerBatchConcurrency: z
      .number()
      .int()
      .min(MIN_SCANNER_CONCURRENCY)
      .max(MAX_SCANNER_CONCURRENCY)
      .optional()
      .describe(`Maximum concurrent embedding requests during directory scans (default: ${DEFAULT_SCANNER_CONCURRENCY})`),
    fileExtensions: z
      .array(z.string().trim().regex(FILE_EXTENSION_PATTERN))
      .min(1)
      .optional()
      .describe("File extension allowlist for codebase indexing (uses built-in defaults if omitted)"),
    includePaths: z
      .array(z.string().trim().min(1))
      .nullable()
      .optional()
      .describe("Workspace-relative subfolder paths to index (indexes whole workspace if omitted or empty)"),
    watcherDebounceMs: z
      .number()
      .int()
      .min(MIN_WATCHER_DEBOUNCE_MS)
      .max(MAX_WATCHER_DEBOUNCE_MS)
      .nullable()
      .optional()
      .describe("Debounce delay in milliseconds for incremental file-watcher updates (default: 5000)"),
    watcherMode: z
      .enum(watcherModes)
      .nullable()
      .optional()
      .describe("File watcher mode: 'live' watches changes automatically; 'manual' only scans on demand"),
  })
  .strict()
  .meta({ ref: "IndexingConfig" })

export type IndexingConfig = z.infer<typeof IndexingConfig>

const Provider = Schema.Literals(providers)
const Store = Schema.Literals(stores)
const WatcherMode = Schema.Literals(watcherModes)
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))
const WatcherDebounce = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(MIN_WATCHER_DEBOUNCE_MS),
  Schema.isLessThanOrEqualTo(MAX_WATCHER_DEBOUNCE_MS),
)
const ScannerConcurrency = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(MIN_SCANNER_CONCURRENCY),
  Schema.isLessThanOrEqualTo(MAX_SCANNER_CONCURRENCY),
)
const Score = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))

export const IndexingSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({ description: "Enable codebase indexing" }),
  provider: Schema.optional(Provider).annotate({
    description: "Embedding provider to use for codebase indexing",
  }),
  model: Schema.optional(Schema.NullOr(Schema.String)).annotate({
    description: "Embedding model ID (uses provider default if omitted)",
  }),
  dimension: Schema.optional(Schema.NullOr(PositiveInt)).annotate({
    description: "Override embedding vector dimension (auto-detected from model if omitted)",
  }),
  vectorStore: Schema.optional(Store).annotate({ description: "Vector store backend (default: lancedb)" }),
  kilo: Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
      baseUrl: Schema.optional(Schema.String),
      organizationId: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Kilo-hosted embedding provider options" }),
  openai: Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "OpenAI embedding provider options" }),
  ollama: Schema.optional(
    Schema.Struct({
      baseUrl: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Ollama embedding provider options" }),
  "openai-compatible": Schema.optional(
    Schema.Struct({
      baseUrl: Schema.optional(Schema.String),
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "OpenAI-compatible embedding provider options" }),
  gemini: Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Gemini embedding provider options" }),
  mistral: Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Mistral embedding provider options" }),
  "vercel-ai-gateway": Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Vercel AI Gateway embedding provider options" }),
  bedrock: Schema.optional(
    Schema.Struct({
      region: Schema.optional(Schema.String),
      profile: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "AWS Bedrock embedding provider options" }),
  openrouter: Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
      specificProvider: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "OpenRouter embedding provider options" }),
  voyage: Schema.optional(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Voyage embedding provider options" }),
  qdrant: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String),
      apiKey: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "Qdrant vector store connection options" }),
  lancedb: Schema.optional(
    Schema.Struct({
      directory: Schema.optional(Schema.String),
    }),
  ).annotate({ description: "LanceDB vector store options" }),
  searchMinScore: Schema.optional(Score).annotate({
    description: "Minimum similarity score for search results (default: 0.35)",
  }),
  searchMaxResults: Schema.optional(PositiveInt).annotate({
    description: "Maximum number of search results (default: 30)",
  }),
  embeddingBatchSize: Schema.optional(PositiveInt).annotate({
    description: "Number of code segments per embedding batch (default: 150)",
  }),
  scannerMaxBatchRetries: Schema.optional(PositiveInt).annotate({
    description: "Maximum retry attempts for failed embedding batches (default: 5)",
  }),
  scannerBatchConcurrency: Schema.optional(ScannerConcurrency).annotate({
    description: `Maximum concurrent embedding requests during directory scans (default: ${DEFAULT_SCANNER_CONCURRENCY})`,
  }),
  fileExtensions: Schema.optional(
    Schema.mutable(
      Schema.Array(Schema.String.check(Schema.isPattern(/^\s*\.?[A-Za-z0-9][A-Za-z0-9_+-]*\s*$/))),
    ).check(Schema.isMinLength(1)),
  ).annotate({
    description: "File extension allowlist for codebase indexing (uses built-in defaults if omitted)",
  }),
  includePaths: Schema.optional(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))).annotate({
    description: "Workspace-relative subfolder paths to index (indexes whole workspace if omitted or empty)",
  }),
  watcherDebounceMs: Schema.optional(Schema.NullOr(WatcherDebounce)).annotate({
    description: "Debounce delay in milliseconds for incremental file-watcher updates (default: 1500)",
  }),
  watcherMode: Schema.optional(Schema.NullOr(WatcherMode)).annotate({
    description: "File watcher mode: 'live' watches changes automatically; 'manual' only scans on demand",
  }),
}).annotate({
  identifier: "IndexingConfig",
  description: "Codebase indexing configuration",
})

export function toIndexingConfigInput(cfg: IndexingConfig | undefined): IndexingConfigInput {
  const provider = cfg?.provider ?? "openai"

  return {
    enabled: cfg?.enabled ?? false,
    embedderProvider: provider,
    vectorStoreProvider: cfg?.vectorStore ?? DEFAULT_VECTOR_STORE,
    modelId: cfg?.model ?? undefined,
    modelDimension: cfg?.dimension ?? undefined,
    lancedbVectorStoreDirectory: cfg?.lancedb?.directory,
    qdrantUrl: cfg?.qdrant?.url,
    qdrantApiKey: cfg?.qdrant?.apiKey,
    searchMinScore: cfg?.searchMinScore,
    searchMaxResults: cfg?.searchMaxResults,
    embeddingBatchSize: cfg?.embeddingBatchSize,
    scannerMaxBatchRetries: cfg?.scannerMaxBatchRetries,
    scannerBatchConcurrency: cfg?.scannerBatchConcurrency,
    fileExtensions: normalizeFileExtensions(cfg?.fileExtensions),
    includePaths: normalizeIncludePaths(cfg?.includePaths),
    watcherDebounceMs: cfg?.watcherDebounceMs ?? undefined,
    watcherMode: cfg?.watcherMode ?? undefined,
    kiloApiKey: cfg?.kilo?.apiKey,
    kiloBaseUrl: cfg?.kilo?.baseUrl,
    kiloOrganizationId: cfg?.kilo?.organizationId,
    openAiKey: cfg?.openai?.apiKey,
    ollamaBaseUrl: cfg?.ollama?.baseUrl,
    openAiCompatibleBaseUrl: cfg?.["openai-compatible"]?.baseUrl,
    openAiCompatibleApiKey: cfg?.["openai-compatible"]?.apiKey,
    geminiApiKey: cfg?.gemini?.apiKey,
    mistralApiKey: cfg?.mistral?.apiKey,
    vercelAiGatewayApiKey: cfg?.["vercel-ai-gateway"]?.apiKey,
    bedrockRegion: cfg?.bedrock?.region,
    bedrockProfile: cfg?.bedrock?.profile,
    openRouterApiKey: cfg?.openrouter?.apiKey,
    openRouterSpecificProvider: cfg?.openrouter?.specificProvider,
    voyageApiKey: cfg?.voyage?.apiKey,
  }
}
