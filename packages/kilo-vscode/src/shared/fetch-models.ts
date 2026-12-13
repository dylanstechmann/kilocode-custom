/**
 * Fetch available models from an OpenAI-compatible /models endpoint.
 * Runs in the extension host — no CLI backend dependency.
 */

type Options = {
  baseURL: string
  apiKey?: string
  headers?: Record<string, string>
}

export type ModelEntry = {
  id: string
  name: string
  limit?: {
    context?: number
    output?: number
  }
}

export class FetchModelsError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message)
    this.name = "FetchModelsError"
  }

  get auth() {
    return this.status === 401 || this.status === 403
  }
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return undefined
}

function firstPositive(candidates: unknown[]): number | undefined {
  for (const value of candidates) {
    const parsed = positiveInt(value)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function extractLimit(item: Record<string, unknown>): ModelEntry["limit"] {
  const nested = asRecord(item.limit) ?? asRecord(item.limits)
  const topProvider = asRecord(item.top_provider)

  const context = firstPositive([
    nested?.context,
    item.context_length,
    item.context_window,
    item.max_model_len,
    item.max_context_length,
    item.input_token_limit,
    topProvider?.context_length,
  ])

  const output = firstPositive([
    nested?.output,
    item.max_output_tokens,
    item.max_completion_tokens,
    item.output_token_limit,
    topProvider?.max_completion_tokens,
  ])

  if (!context && !output) return undefined
  return {
    ...(context ? { context } : {}),
    ...(output ? { output } : {}),
  }
}

export async function fetchOpenAIModels(opts: Options): Promise<ModelEntry[]> {
  const url = opts.baseURL.replace(/\/+$/, "") + "/models"
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...opts.headers,
  }
  if (opts.apiKey) {
    headers["Authorization"] = `Bearer ${opts.apiKey}`
  }

  const response = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw new FetchModelsError(`HTTP ${response.status}: ${text.slice(0, 200)}`, response.status)
  }

  const body = (await response.json()) as { data?: Array<Record<string, unknown>> }
  const items = body?.data
  if (!Array.isArray(items)) return []

  const seen = new Set<string>()
  const result: ModelEntry[] = []
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    const id = typeof item.id === "string" ? item.id.trim() : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    const limit = extractLimit(item)
    result.push({
      id,
      name: typeof item.name === "string" ? item.name.trim() : id,
      ...(limit ? { limit } : {}),
    })
  }
  result.sort((a, b) => a.id.localeCompare(b.id))
  return result
}
