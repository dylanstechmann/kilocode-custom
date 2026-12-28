import { Mutex } from "async-mutex"

type EmbeddingItem = { embedding: string | number[] }

type EmbeddingUsage = {
  prompt_tokens?: number
  total_tokens?: number
}

export type RateLimitState = {
  isRateLimited: boolean
  rateLimitResetTime: number
  consecutiveRateLimitErrors: number
  lastRateLimitError: number
  mutex: Mutex
}

export function createRateLimitState(): RateLimitState {
  return {
    isRateLimited: false,
    rateLimitResetTime: 0,
    consecutiveRateLimitErrors: 0,
    lastRateLimitError: 0,
    mutex: new Mutex(),
  }
}

export function projectEmbeddingResponse(response: { data: EmbeddingItem[]; usage?: EmbeddingUsage }): {
  embeddings: number[][]
  usage: { promptTokens: number; totalTokens: number }
} {
  return {
    embeddings: response.data.map((item) => {
      if (typeof item.embedding !== "string") return item.embedding
      const buffer = Buffer.from(item.embedding, "base64")
      return Array.from(new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4))
    }),
    usage: {
      promptTokens: response.usage?.prompt_tokens || 0,
      totalTokens: response.usage?.total_tokens || 0,
    },
  }
}

export async function waitForRateLimit(state: RateLimitState): Promise<void> {
  const release = await state.mutex.acquire()

  if (state.isRateLimited && state.rateLimitResetTime > Date.now()) {
    const wait = state.rateLimitResetTime - Date.now()
    release()
    await new Promise((resolve) => setTimeout(resolve, wait))
    return
  }

  if (state.isRateLimited) {
    state.isRateLimited = false
    state.consecutiveRateLimitErrors = 0
  }

  release()
}

export async function updateRateLimitState(state: RateLimitState): Promise<void> {
  const release = await state.mutex.acquire()
  const now = Date.now()

  state.consecutiveRateLimitErrors = now - state.lastRateLimitError < 60000 ? state.consecutiveRateLimitErrors + 1 : 1
  state.lastRateLimitError = now
  state.isRateLimited = true
  state.rateLimitResetTime = now + Math.min(5000 * Math.pow(2, state.consecutiveRateLimitErrors - 1), 300000)

  release()
}

export async function getRateLimitDelay(state: RateLimitState): Promise<number> {
  const release = await state.mutex.acquire()
  const delay = state.isRateLimited && state.rateLimitResetTime > Date.now() ? state.rateLimitResetTime - Date.now() : 0
  release()
  return delay
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
])

/**
 * Classifies transient gateway/timeout/socket errors that are safe to retry with backoff.
 * Note: HTTP 500 is intentionally excluded (treated as non-retryable per embedder retry contract).
 */
export function isTransientEmbeddingError(error: unknown, status: number | undefined): boolean {
  if (status !== undefined) {
    return status === 408 || status === 502 || status === 503 || status === 504
  }
  if (!(error instanceof Error)) return false
  const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code
  if (code && TRANSIENT_ERROR_CODES.has(code)) return true
  if (error.name === "AbortError" || error.name === "APIConnectionTimeoutError") return true
  return /timed out|timeout|fetch failed|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(error.message)
}

export async function maybeRetryEmbeddingError(opts: {
  error: unknown
  attempts: number
  maxRetries: number
  initialDelayMs: number
  label: string
  status: number | undefined
  onRateLimit: () => Promise<void>
  getRateLimitDelay: () => Promise<number>
  warn: (message: string) => void
}): Promise<boolean> {
  const hasMoreAttempts = opts.attempts < opts.maxRetries - 1
  const httpError = opts.error as { status?: number }
  if (httpError?.status === 429 || opts.status === 429) {
    await opts.onRateLimit()
    if (hasMoreAttempts) {
      const baseDelay = opts.initialDelayMs * Math.pow(2, opts.attempts)
      const globalDelay = await opts.getRateLimitDelay()
      const delayMs = Math.max(baseDelay, globalDelay)
      opts.warn(`Rate limit hit, retrying in ${delayMs}ms (attempt ${opts.attempts + 1}/${opts.maxRetries})`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      return true
    }
  }
  if (hasMoreAttempts && isTransientEmbeddingError(opts.error, opts.status)) {
    const delayMs = opts.initialDelayMs * Math.pow(2, opts.attempts)
    opts.warn(
      `Transient ${opts.label} error (${opts.status ?? "network"}), retrying in ${delayMs}ms (attempt ${opts.attempts + 1}/${opts.maxRetries})`,
    )
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    return true
  }
  return false
}
