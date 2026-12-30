import { Cause, Duration, Effect, Option } from "effect"
import { minimatch } from "minimatch"
import type { Ripgrep } from "@opencode-ai/core/ripgrep"
import { allowed } from "@opencode-ai/core/kilocode/fff"
import type { MarketplaceItem } from "./schema"

// Bounds a scan on very large trees. Patterns found before the budget runs out are kept.
const BUDGET = Duration.seconds(15)
const CACHE_TTL_MS = 60_000
// The previous VS Code scan always skipped these directories. Keep that guarantee even
// when the workspace is not a git repository and has no .gitignore.
const EXCLUDE = "**/{node_modules,dist,build,out,.kilo,.opencode,.kilocode}/**"

type CachedEntry = {
  found: string[]
  expires: number
}

// WeakMap keyed by the Ripgrep service instance so unit tests with distinct stubs never collide.
const cacheByRipgrep = new WeakMap<object, Map<string, CachedEntry>>()
const inFlightByRipgrep = new WeakMap<object, Map<string, Promise<string[] | undefined>>>()

/** Unique `suggest_for.filename` patterns of the given items. */
export function patterns(items: readonly MarketplaceItem[]): string[] {
  return Array.from(new Set(items.flatMap((item) => item.suggest_for?.filename ?? [])))
}

function matches(file: string, pattern: string) {
  return minimatch(file, `**/${pattern}`, { dot: true })
}

// Group filename patterns so plain basenames (no `/`, `{`, `}`, `,`) share one `**/{a,b,...}`
// glob — letting ripgrep's `--type-add` prefilter prune non-matching files in Rust — while path
// patterns and brace/comma patterns search in separate groups so one malformed pattern cannot
// break the others.
function groups(list: readonly string[]): Array<{ patterns: string[]; basenameOnly: boolean }> {
  const plain: string[] = []
  const withSlash: string[] = []
  const special: string[][] = []
  for (const pattern of list) {
    if (/[{},]/.test(pattern)) {
      special.push([pattern])
      continue
    }
    if (pattern.includes("/")) {
      withSlash.push(pattern)
      continue
    }
    plain.push(pattern)
  }
  const result: Array<{ patterns: string[]; basenameOnly: boolean }> = []
  if (plain.length > 0) result.push({ patterns: plain, basenameOnly: true })
  if (withSlash.length > 0) result.push({ patterns: withSlash, basenameOnly: false })
  for (const item of special) result.push({ patterns: item, basenameOnly: false })
  return result
}

function groupGlob(group: { patterns: readonly string[]; basenameOnly: boolean }): string {
  if (group.patterns.length === 1) return `**/${group.patterns[0]}`
  if (group.basenameOnly) return `**/{${group.patterns.join(",")}}`
  return `{${group.patterns.map((p) => `**/${p}`).join(",")}}`
}

/**
 * Returns the `suggest_for.filename` patterns that match at least one file in
 * `directory`. Ripgrep honors .gitignore and other ignore files, so ignored
 * build output, virtual environments, and data folders are never walked.
 */
export const detect = Effect.fn("MarketplaceRelevance.detect")(function* (input: {
  ripgrep: Ripgrep.Interface
  directory: string
  items: readonly MarketplaceItem[]
}) {
  const list = patterns(input.items)
  // Home and filesystem roots are not projects; scanning them would walk the whole disk.
  if (list.length === 0 || !allowed(input.directory)) return []

  const key = `${input.directory}\0${list.toSorted().join("\0")}`
  let dirCache = cacheByRipgrep.get(input.ripgrep)
  if (!dirCache) {
    dirCache = new Map()
    cacheByRipgrep.set(input.ripgrep, dirCache)
  }
  const cached = dirCache.get(key)
  if (cached && cached.expires > Date.now()) {
    return [...cached.found]
  }

  let flights = inFlightByRipgrep.get(input.ripgrep)
  if (!flights) {
    flights = new Map()
    inFlightByRipgrep.set(input.ripgrep, flights)
  }
  const pending = flights.get(key)
  if (pending) {
    const joined = yield* Effect.promise(() => pending)
    if (joined !== undefined) return [...joined]
  }

  const deferred = Promise.withResolvers<string[] | undefined>()
  flights.set(key, deferred.promise)

  const found = new Set<string>()
  let hadTransientError = false
  let completed = false
  let resolvedValue: string[] | undefined

  const search = (pattern: string) =>
    input.ripgrep.glob({
      cwd: input.directory,
      pattern: `**/${pattern}`,
      limit: 1,
      hidden: true,
      noRequireGit: true,
      exclude: [EXCLUDE],
    })

  const scan = (group: { patterns: readonly string[]; basenameOnly: boolean }): Effect.Effect<void, Ripgrep.Error> =>
    Effect.gen(function* () {
      const left = group.patterns.filter((pattern) => !found.has(pattern))
      if (left.length === 0) return
      // Single bounded walk per group: `filter` records newly-matched patterns and drops duplicate
      // files for already-matched patterns before they count toward `limit`, eliminating repeated
      // full-workspace ripgrep restarts.
      const result = yield* input.ripgrep.glob({
        cwd: input.directory,
        pattern: groupGlob({ patterns: left, basenameOnly: group.basenameOnly }),
        limit: left.length,
        hidden: true,
        noRequireGit: true,
        exclude: [EXCLUDE],
        filter: (file) => {
          let newlyMatched = false
          for (const pattern of left) {
            if (found.has(pattern) || !matches(file, pattern)) continue
            found.add(pattern)
            newlyMatched = true
          }
          return newlyMatched
        },
      })
      // Also inspect returned items in case a stubbed Ripgrep implementation ignores `filter`.
      for (const item of result.items) {
        for (const pattern of left) {
          if (!found.has(pattern) && matches(item.path, pattern)) found.add(pattern)
        }
      }
      // A malformed pattern makes ripgrep reject the whole alternation, so search the
      // still-missing patterns alone. A transient error sets partial without
      // invalidPattern, and must not trigger a fresh walk per pattern.
      if (result.invalidPattern && left.length > 1) {
        for (const pattern of left.filter((item) => !found.has(item))) {
          const single = yield* search(pattern)
          if (single.items.some((item) => matches(item.path, pattern))) found.add(pattern)
        }
        return
      }
      if (result.partial && !result.invalidPattern) hadTransientError = true
    })

  return yield* Effect.forEach(
    groups(list),
    (group) =>
      scan(group).pipe(
        Effect.catch((err) => {
          hadTransientError = true
          return Effect.logWarning("marketplace relevance search failed", { err })
        }),
      ),
    {
      discard: true,
    },
  ).pipe(
    // A scan failure must never break the marketplace response; return no matches instead.
    Effect.catchCause((cause) => {
      hadTransientError = true
      return Effect.logWarning("marketplace relevance scan failed", { cause: Cause.pretty(cause) })
    }),
    Effect.timeoutOption(BUDGET),
    Effect.map((outcome) => {
      const result = [...found]
      completed = true
      resolvedValue = result
      // Only cache complete scans without transient errors or budget timeouts.
      if (Option.isSome(outcome) && !hadTransientError) {
        dirCache!.set(key, { found: result, expires: Date.now() + CACHE_TTL_MS })
      }
      return result
    }),
    Effect.ensuring(
      Effect.sync(() => {
        if (flights!.get(key) === deferred.promise) flights!.delete(key)
        deferred.resolve(completed ? resolvedValue : undefined)
      }),
    ),
  )
})
