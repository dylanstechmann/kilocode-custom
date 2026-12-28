export * as ConfigProviderV1 from "./provider"

import { Schema } from "effect"
import { PROMPTS, AI_SDK_PROVIDERS } from "@kilocode/kilo-gateway" // kilocode_change
import { PositiveInt } from "../../schema"

export const ModelStatus = Schema.Literals(["alpha", "beta", "deprecated", "active"])

// kilocode_change start - OpenRouter provider routing schema
const OpenRouterSortBy = Schema.Literals(["price", "throughput", "latency"])

const OpenRouterProviderSort = Schema.Union([
  OpenRouterSortBy,
  Schema.Struct({
    by: Schema.optional(OpenRouterSortBy),
    partition: Schema.optional(Schema.Literals(["model", "none"])),
  }),
])

const OpenRouterQuantization = Schema.Literals([
  "int4",
  "int8",
  "fp4",
  "fp6",
  "fp8",
  "fp16",
  "bf16",
  "fp32",
  "unknown",
])

const OpenRouterPercentileThresholds = Schema.Struct({
  p50: Schema.optional(Schema.Finite),
  p75: Schema.optional(Schema.Finite),
  p90: Schema.optional(Schema.Finite),
  p99: Schema.optional(Schema.Finite),
})

export const OpenRouterProviderRouting = Schema.StructWithRest(
  Schema.Struct({
    sort: Schema.optional(Schema.NullOr(OpenRouterProviderSort)).annotate({
      description: "Sort OpenRouter providers by price, throughput, or latency",
    }),
    order: Schema.optional(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))).annotate({
      description: "Preferred OpenRouter provider slugs to try in order",
    }),
    only: Schema.optional(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))).annotate({
      description: "Allow only these OpenRouter provider slugs",
    }),
    ignore: Schema.optional(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))).annotate({
      description: "Skip these OpenRouter provider slugs",
    }),
    allow_fallbacks: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
      description: "Whether to allow backup providers when preferred ones are unavailable",
    }),
    require_parameters: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
      description: "Only use providers that support all parameters in the request",
    }),
    data_collection: Schema.optional(Schema.NullOr(Schema.Literals(["allow", "deny"]))).annotate({
      description: "Control whether to use providers that may store data",
    }),
    zdr: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
      description: "Restrict routing to Zero Data Retention (ZDR) endpoints only",
    }),
    quantizations: Schema.optional(Schema.NullOr(Schema.mutable(Schema.Array(OpenRouterQuantization)))).annotate({
      description: "Filter providers by model quantization levels",
    }),
    preferred_min_throughput: Schema.optional(
      Schema.NullOr(Schema.Union([Schema.Finite, OpenRouterPercentileThresholds])),
    ).annotate({
      description: "Preferred minimum throughput in tokens per second (number or percentile thresholds)",
    }),
    preferred_max_latency: Schema.optional(
      Schema.NullOr(Schema.Union([Schema.Finite, OpenRouterPercentileThresholds])),
    ).annotate({
      description: "Preferred maximum latency (TTFT) in seconds (number or percentile thresholds)",
    }),
    max_price: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          prompt: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
          completion: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
          image: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
          audio: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
          request: Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
        }),
      ),
    ).annotate({
      description: "Maximum price caps for the request",
    }),
  }),
  [Schema.Record(Schema.String, Schema.Any)],
)
// kilocode_change end

const InterleavedField = Schema.Union([
  Schema.Literals(["reasoning", "reasoning_content", "reasoning_text"]),
  Schema.String,
])

export const Model = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  family: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.Literals(PROMPTS)), // kilocode_change
  isFree: Schema.optional(Schema.Boolean), // kilocode_change
  ai_sdk_provider: Schema.optional(Schema.Literals(AI_SDK_PROVIDERS)), // kilocode_change
  release_date: Schema.optional(Schema.String),
  attachment: Schema.optional(Schema.Boolean),
  reasoning: Schema.optional(Schema.NullOr(Schema.Boolean)), // kilocode_change - allow null so reasoning can be removed via stripNulls on save
  temperature: Schema.optional(Schema.Boolean),
  tool_call: Schema.optional(Schema.Boolean),
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      InterleavedField,
      Schema.Struct({
        field: InterleavedField,
      }),
    ]),
  ),
  cost: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
      context_over_200k: Schema.optional(
        Schema.Struct({
          input: Schema.Finite,
          output: Schema.Finite,
          cache_read: Schema.optional(Schema.Finite),
          cache_write: Schema.optional(Schema.Finite),
        }),
      ),
    }),
  ),
  // kilocode_change start - allow partial limits and null sentinels for custom providers
  limit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        context: Schema.optional(Schema.NullOr(Schema.Finite)),
        input: Schema.optional(Schema.NullOr(Schema.Finite)),
        output: Schema.optional(Schema.NullOr(Schema.Finite)),
      }),
    ),
  ),
  modalities: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        input: Schema.optional(
          Schema.mutable(Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"]))),
        ),
        output: Schema.optional(
          Schema.mutable(Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"]))),
        ),
      }),
    ),
  ),
  // kilocode_change end
  experimental: Schema.optional(Schema.Boolean),
  status: Schema.optional(ModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  variants: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.NullOr(
        // kilocode_change - allow null values so removed variants can be deleted via stripNulls on save
        Schema.StructWithRest(
          Schema.Struct({
            disabled: Schema.optional(Schema.Boolean).annotate({ description: "Disable this variant for the model" }),
          }),
          [Schema.Record(Schema.String, Schema.Any)],
        ),
      ),
    ).annotate({ description: "Variant-specific configuration" }),
  ),
})

export const Info = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  env: Schema.optional(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))), // kilocode_change - allow null so env can be cleared via stripNulls on save
  id: Schema.optional(Schema.String),
  npm: Schema.optional(Schema.String),
  whitelist: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  blacklist: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  options: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        apiKey: Schema.optional(Schema.NullOr(Schema.String)), // kilocode_change - allow null so options.apiKey can be cleared on save
        baseURL: Schema.optional(Schema.String),
        enterpriseUrl: Schema.optional(Schema.String).annotate({
          description: "GitHub Enterprise URL for copilot authentication",
        }),
        setCacheKey: Schema.optional(Schema.Boolean).annotate({
          description: "Enable promptCacheKey for this provider (default false)",
        }),
        timeout: Schema.optional(
          Schema.Union([PositiveInt, Schema.Literal(false)]).annotate({
            description: "Timeout in milliseconds for full requests to this provider. Set to false to disable timeout.",
          }),
        ).annotate({
          description: "Timeout in milliseconds for full requests to this provider. Set to false to disable timeout.",
        }),
        headerTimeout: Schema.optional(
          Schema.Union([PositiveInt, Schema.Literal(false)]).annotate({
            description:
              "Timeout in milliseconds to wait for response headers. Provider integrations may set defaults. Set to false to disable timeout.",
          }),
        ).annotate({
          description:
            "Timeout in milliseconds to wait for response headers. Provider integrations may set defaults. Set to false to disable timeout.",
        }),
        chunkTimeout: Schema.optional(PositiveInt).annotate({
          description:
            "Timeout in milliseconds between streamed SSE chunks for this provider. If no chunk arrives within this window, the request is aborted.",
        }),
        // kilocode_change start
        provider: Schema.optional(Schema.NullOr(OpenRouterProviderRouting)).annotate({
          description:
            "OpenRouter provider routing preferences (sort by price/throughput/latency, order, quantizations, ZDR)",
        }),
        // kilocode_change end
      }),
      [Schema.Record(Schema.String, Schema.Any)],
    ),
  ),
  models: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Model))), // kilocode_change - allow null values so removed models can be deleted via stripNulls on save
}).annotate({ identifier: "ProviderConfig" })
export type Info = Schema.Schema.Type<typeof Info>
