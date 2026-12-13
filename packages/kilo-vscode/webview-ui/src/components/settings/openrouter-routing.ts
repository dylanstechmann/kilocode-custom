import type {
  Config,
  OpenRouterPercentileThresholds,
  OpenRouterProviderRouting,
  OpenRouterProviderSort,
  OpenRouterQuantization,
  OpenRouterSortBy,
} from "../../types/messages"

export const OPENROUTER_SORT_OPTIONS: ReadonlyArray<{ value: "" | OpenRouterSortBy; label: string }> = [
  { value: "", label: "Default (OpenRouter auto)" },
  { value: "price", label: "Price (lowest cost)" },
  { value: "throughput", label: "Throughput (fastest)" },
  { value: "latency", label: "Latency (lowest TTFT)" },
]

export const OPENROUTER_DATA_COLLECTION_OPTIONS: ReadonlyArray<{ value: "" | "allow" | "deny"; label: string }> = [
  { value: "", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
]

export const OPENROUTER_FALLBACK_OPTIONS: ReadonlyArray<{ value: "" | "allow" | "deny"; label: string }> = [
  { value: "", label: "Default (allow)" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
]

export const OPENROUTER_QUANTIZATIONS: readonly OpenRouterQuantization[] = [
  "int4",
  "int8",
  "fp4",
  "fp6",
  "fp8",
  "fp16",
  "bf16",
  "fp32",
]

export function readOpenRouterRouting(config: Config): OpenRouterProviderRouting {
  const raw = config.provider?.openrouter?.options?.provider
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  return raw as OpenRouterProviderRouting
}

export function readSortValue(sort: OpenRouterProviderSort | null | undefined): "" | OpenRouterSortBy {
  if (sort === "price" || sort === "throughput" || sort === "latency") return sort
  if (sort && typeof sort === "object" && (sort.by === "price" || sort.by === "throughput" || sort.by === "latency")) {
    return sort.by
  }
  return ""
}

export function hasOpenRouterRouting(routing: OpenRouterProviderRouting): boolean {
  return Boolean(
    readSortValue(routing.sort) ||
      (routing.order && routing.order.length > 0) ||
      (routing.only && routing.only.length > 0) ||
      (routing.ignore && routing.ignore.length > 0) ||
      routing.allow_fallbacks !== undefined && routing.allow_fallbacks !== null ||
      routing.require_parameters === true ||
      routing.data_collection ||
      routing.zdr === true ||
      (routing.quantizations && routing.quantizations.length > 0) ||
      (routing.preferred_min_throughput !== undefined && routing.preferred_min_throughput !== null) ||
      (routing.preferred_max_latency !== undefined && routing.preferred_max_latency !== null),
  )
}

export function parseProviderSlugList(input: string): string[] | null {
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of input.split(",")) {
    const slug = part.trim()
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    result.push(slug)
  }
  return result.length > 0 ? result : null
}

export function toggleQuantization(
  current: readonly OpenRouterQuantization[] | null | undefined,
  quant: OpenRouterQuantization,
): OpenRouterQuantization[] | null {
  const existing = current ?? []
  const next = existing.includes(quant) ? existing.filter((item) => item !== quant) : [...existing, quant]
  return next.length > 0 ? next : null
}

export function parsePositiveNumber(input: string): number | null | undefined {
  const trimmed = input.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0) return undefined
  return num
}

export function isPercentileThreshold(value: unknown): value is OpenRouterPercentileThresholds {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

export function formatThresholdInput(value: number | OpenRouterPercentileThresholds | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : ""
}

export function buildOpenRouterRoutingPatch(patch: Partial<OpenRouterProviderRouting>): Partial<Config> {
  return {
    provider: {
      openrouter: {
        options: {
          provider: patch,
        },
      },
    },
  }
}

export function buildOpenRouterRoutingResetPatch(): Partial<Config> {
  return {
    provider: {
      openrouter: {
        options: {
          provider: null,
        },
      },
    },
  }
}
