// Provider/model types for model selector

export interface ProviderModel {
  id: string
  name: string
  inputPrice?: number
  outputPrice?: number
  contextLength?: number
  releaseDate?: string
  latest?: boolean
  // Actual shape returned by the server (Provider.Model)
  limit?: { context: number; input?: number; output: number }
  variants?: Record<string, Record<string, unknown>>
  capabilities?: {
    reasoning: boolean
    input?: { text: boolean; image: boolean; audio: boolean; video: boolean; pdf: boolean }
  }
  options?: { description?: string }
  autoRouting?: { models: string[] }
  recommendedIndex?: number
  isFree?: boolean
  mayTrainOnYourPrompts?: boolean
  hasUserByokAvailable?: boolean
  terminalBench?: {
    overallScore: number
    avgAttemptCostUsd: number
  }
  cost?: {
    input: number
    output: number
    cache?: {
      read: number
      write: number
    }
  }
}

export interface Provider {
  id: string
  name: string
  models: Record<string, ProviderModel>
  source?: "env" | "config" | "custom" | "api"
  env?: string[]
  metadata?: {
    noteKey?: string
    icon?: string
    priority?: number
  }
}

export interface ModelSelection {
  providerID: string
  modelID: string
}

export interface ModelUsage {
  count: number
  lastUsed: number
}

export type ModelUsageMap = Record<string, ModelUsage>

export type ProviderAuthState = "api" | "oauth" | "wellknown"

export type OpenRouterSortBy = "price" | "throughput" | "latency"

export type OpenRouterProviderSort =
  | OpenRouterSortBy
  | {
      by?: OpenRouterSortBy
      partition?: "model" | "none"
    }

export type OpenRouterQuantization = "int4" | "int8" | "fp4" | "fp6" | "fp8" | "fp16" | "bf16" | "fp32" | "unknown"

export interface OpenRouterPercentileThresholds {
  p50?: number
  p75?: number
  p90?: number
  p99?: number
}

export interface OpenRouterProviderRouting {
  sort?: OpenRouterProviderSort | null
  order?: string[] | null
  only?: string[] | null
  ignore?: string[] | null
  allow_fallbacks?: boolean | null
  require_parameters?: boolean | null
  data_collection?: "allow" | "deny" | null
  zdr?: boolean | null
  quantizations?: OpenRouterQuantization[] | null
  preferred_min_throughput?: number | OpenRouterPercentileThresholds | null
  preferred_max_latency?: number | OpenRouterPercentileThresholds | null
  max_price?: {
    prompt?: number | string
    completion?: number | string
    image?: number | string
    audio?: number | string
    request?: number | string
  } | null
}

export interface ProviderConfig {
  name?: string
  api_key?: string
  base_url?: string
  models?: Record<string, unknown>
  npm?: string
  env?: string[]
  options?: Record<string, unknown> & {
    provider?: OpenRouterProviderRouting | null
  }
}
