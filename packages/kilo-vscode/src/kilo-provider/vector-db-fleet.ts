import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import type { FleetDatabaseActionInput } from "../../webview-ui/src/types/messages/extension-messages"
import type { IndexingProvider } from "../../webview-ui/src/types/messages/config"

export const FLEET_FOLLOWUP_DELAYS_MS = [3_000, 10_000] as const

const FLEET_ACTIONS: readonly FleetDatabaseActionInput["action"][] = [
  "index",
  "rescan",
  "compact",
  "prune",
  "clean",
  "cancel",
  "pause",
]

const PROVIDERS: readonly IndexingProvider[] = [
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
]

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)
  const unique = Array.from(new Set(items))
  return unique.length > 0 ? unique : undefined
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer !== "object" || timer === null || !("unref" in timer)) return
  ;(timer as { unref?: () => void }).unref?.()
}

export type FleetRequestBody = { ok: true; body: FleetDatabaseActionInput } | { ok: false; error: string }

function normalizePaths(value: unknown, label: string): { paths?: string[]; error?: string } {
  const raw = Array.isArray(value) ? value : undefined
  const paths = normalizeIncludePaths(strings(value))
  if (raw && raw.length > 0 && (!paths || paths.length === 0)) {
    return { error: `No matching folders for the selected ${label}.` }
  }
  return paths && paths.length > 0 ? { paths } : {}
}

/**
 * Whitelists webview -> host fleet message fields into a flat POST /indexing/databases/fleet body.
 * Returns null for unknown/unsupported action strings (never silently defaults to a job action).
 */
export function buildFleetRequestBody(input: Record<string, unknown>): FleetRequestBody | null {
  const action = FLEET_ACTIONS.find((a) => a === input.action)
  if (!action) return null
  const include = normalizePaths(input.includePaths, "includePaths")
  if (include.error) return { ok: false, error: include.error }
  const priority = normalizePaths(input.priorityPaths, "priorityPaths")
  if (priority.error) return { ok: false, error: priority.error }
  const provider = PROVIDERS.find((p) => p === input.provider)
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined
  const dimension =
    typeof input.dimension === "number" && Number.isInteger(input.dimension) && input.dimension > 0
      ? input.dimension
      : undefined
  const jobId = typeof input.jobId === "string" && input.jobId.trim() ? input.jobId.trim() : undefined
  return {
    ok: true,
    body: {
      action,
      ...(include.paths ? { includePaths: include.paths } : {}),
      ...(priority.paths ? { priorityPaths: priority.paths } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(dimension !== undefined ? { dimension } : {}),
      ...(typeof input.includeRootFallback === "boolean" ? { includeRootFallback: input.includeRootFallback } : {}),
      ...(jobId ? { jobId } : {}),
    },
  }
}

/**
 * Schedules follow-up list refreshes (default ~3s and ~10s) after a fleet enqueue/cancel so
 * background job progress, queue lanes, and maintenance states reach the webview after enqueue returns.
 * Timer handles are registered in `timers` (cleared on dispose), removed on fire, and unref'd.
 */
export function scheduleVectorDbRefresh(
  timers: Set<ReturnType<typeof setTimeout>>,
  refresh: () => void | Promise<void>,
  delaysMs: readonly number[] = FLEET_FOLLOWUP_DELAYS_MS,
): void {
  for (const delay of delaysMs) {
    if (!Number.isFinite(delay) || delay < 0) continue
    const timer = setTimeout(() => {
      timers.delete(timer)
      Promise.resolve()
        .then(refresh)
        .catch((err: unknown) => {
          console.warn("[Kilo New] Globe follow-up vector database refresh failed:", err)
        })
    }, delay)
    timers.add(timer)
    unrefTimer(timer)
  }
}
