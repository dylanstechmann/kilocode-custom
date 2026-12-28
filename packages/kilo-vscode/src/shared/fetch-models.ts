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

const MAX_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

async function fetchWithSafeRedirects(
  initialUrl: URL,
  baseHeaders: Record<string, string>,
  authHeaders: Record<string, string>,
): Promise<Response | undefined> {
  let currentUrl = initialUrl
  let currentHeaders = authHeaders
  let response: Response | undefined
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    response = await fetch(currentUrl.toString(), {
      method: "GET",
      headers: currentHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    })
    if (!REDIRECT_STATUSES.has(response.status)) break
    const location = response.headers.get("location")
    if (!location) break
    if (hop === MAX_REDIRECTS) {
      throw new FetchModelsError("Too many redirects while fetching models", response.status)
    }
    const nextUrl = new URL(location, currentUrl)
    if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
      throw new FetchModelsError(`Unsupported redirect protocol: ${nextUrl.protocol}`, response.status)
    }
    // Strip Authorization and custom headers whenever a redirect crosses origins.
    if (nextUrl.origin !== initialUrl.origin) currentHeaders = baseHeaders
    currentUrl = nextUrl
  }
  return response
}

function parseModelEntries(items: unknown): ModelEntry[] {
  if (!Array.isArray(items)) return []
  const seen = new Set<string>()
  const result: ModelEntry[] = []
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    const limit = extractLimit(rec)
    result.push({
      id,
      name: typeof rec.name === "string" ? rec.name.trim() : id,
      ...(limit ? { limit } : {}),
    })
  }
  result.sort((a, b) => a.id.localeCompare(b.id))
  return result
}

export async function fetchOpenAIModels(opts: Options): Promise<ModelEntry[]> {
  const initialUrl = new URL(opts.baseURL.replace(/\/+$/, "") + "/models")
  const baseHeaders: Record<string, string> = { "Content-Type": "application/json" }
  const authHeaders: Record<string, string> = {
    ...baseHeaders,
    ...opts.headers,
    ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
  }

  const response = await fetchWithSafeRedirects(initialUrl, baseHeaders, authHeaders)
  if (!response || !response.ok) {
    const status = response?.status ?? 0
    const text = (await response?.text().catch(() => "")) ?? ""
    throw new FetchModelsError(`HTTP ${status}: ${text.slice(0, 200)}`, status)
  }

  const body = (await response.json()) as { data?: unknown }
  return parseModelEntries(body?.data)
}
