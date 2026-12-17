import fs from "fs/promises"
import { glob } from "glob"
import ignore, { type Ignore } from "ignore"
import pLimit from "p-limit"
import path from "path"
import { FileIgnore } from "../../file/ignore"
import { withFsRetry } from "./fs-retry"
import { ScanScheduler } from "./worker-scheduler"

const IGNORE_READ_CONCURRENCY = 8

const files = [".gitignore", ".kilocodeignore"] as const
const order = new Map(files.map((name, index) => [name, index]))

type Entry = {
  dir: string
  name: string
  txt: string | undefined
}

export interface IgnoreMatcher {
  ignores(filePath: string): boolean
  // Directory globs (relative to root) a native file watcher can safely prune.
  // Optional and best-effort: correctness stays in ignores(); this only trims
  // watch descriptors so large repos don't exhaust inotify (ENOSPC).
  watchIgnoreGlobs?(): readonly string[]
}

function notFound(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false
  }
  return "code" in err && err.code === "ENOENT"
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function depth(dir: string): number {
  if (!dir) {
    return 0
  }
  return dir.split("/").length
}

function relative(root: string, filePath: string): string | undefined {
  const rel = toPosix(path.relative(root, filePath))
  if (!rel || rel === ".") {
    return
  }
  if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
    return
  }
  return rel
}

async function read(filePath: string): Promise<string | undefined> {
  return withFsRetry(() => fs.readFile(filePath, "utf8")).catch((err) => {
    if (notFound(err)) {
      return undefined
    }
    throw err
  })
}

function escape(dir: string): string {
  return dir
    .split("/")
    .map((part) => part.replace(/[\\[\]*?!#]/g, "\\$&"))
    .join("/")
}

function discovery(): string[] {
  // Single source of truth for the anchored prune globs (see FileIgnore.globs).
  return FileIgnore.globs()
}

function rules(dir: string, txt: string): string[] {
  const result = []
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) {
      continue
    }

    const negated = line.startsWith("!")
    const raw = negated ? line.slice(1) : line
    const anchored = raw.startsWith("/")
    const body = anchored ? raw.slice(1) : raw
    if (!body) {
      continue
    }

    const root = escape(dir)
    const match = body.endsWith("/") ? body.slice(0, -1) : body
    const scoped = anchored || match.includes("/") ? `${root}/${body}` : `${root}/**/${body}`
    result.push(negated ? `!${scoped}` : scoped)
  }
  return result
}

// Glob metacharacters (matching discovery()'s set, including `!`, which parcel
// treats as negation) that we don't translate into watcher globs; such patterns
// fall back to ignores() rather than risk drift or an inverted (negation) prune.
const GLOB_META = /[*?![\]{}()]/

// Derive best-effort directory-prune globs for the native watcher from the same
// .gitignore/.kilocodeignore lines. Only non-negated, non-glob directory patterns
// are emitted, and any candidate a re-include (!) could reach is dropped: parcel's
// ignore cannot honor negation, so an over-prune would silently stop indexing a
// re-included file. Under-pruning only costs a few watch descriptors.
//
// parcel matches glob entries (those containing `*`) against paths relative to the
// subscribed root and resolves plain entries to absolute paths, so both the
// `**/name` / `dir/**/name` globs and the anchored plain forms prune correctly.
type ExactNegation = {
  path: string
  isDir: boolean
}

function intersectsSubtree(globPattern: string, negatedDir: string): boolean {
  if (!negatedDir) return true
  if (globPattern.startsWith("**/")) return true
  const base = globPattern.includes("/**/") ? globPattern.split("/**/")[0]! : globPattern
  return (
    base === negatedDir ||
    base.startsWith(`${negatedDir}/`) ||
    negatedDir.startsWith(`${base}/`)
  )
}

function blocksExactNegation(globPattern: string, negation: ExactNegation): boolean {
  if (globPattern.startsWith("**/")) {
    const name = globPattern.slice(3)
    return negation.path.split("/").includes(name)
  }
  const starIdx = globPattern.indexOf("/**/")
  if (starIdx !== -1) {
    const base = globPattern.slice(0, starIdx)
    const name = globPattern.slice(starIdx + 4)
    if (!negation.path.startsWith(`${base}/`)) return false
    return negation.path.slice(base.length + 1).split("/").includes(name)
  }
  if (negation.path === globPattern || negation.path.startsWith(`${globPattern}/`)) {
    return true
  }
  if (negation.isDir && globPattern.startsWith(`${negation.path}/`)) {
    return true
  }
  return false
}

function pruneGlobs(entries: Entry[]): string[] {
  const wildcardNegatedDirs = new Set<string>()
  const exactNegations: ExactNegation[] = []

  for (const entry of entries) {
    const dirHasMeta = !!entry.dir && GLOB_META.test(entry.dir)
    for (const line of (entry.txt ?? "").split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      if (!trimmed.startsWith("!")) continue

      const raw = trimmed.slice(1)
      const anchored = raw.startsWith("/")
      const withoutAnchor = anchored ? raw.slice(1) : raw
      const isDir = withoutAnchor.endsWith("/")
      const body = isDir ? withoutAnchor.slice(0, -1) : withoutAnchor
      if (!body) continue

      // Concrete anchored/path-prefixed negations (e.g. `!.vscode/settings.json`, `!/build/keep.ts`)
      // can only re-include paths along that exact path, so unrelated ignored directories stay prunable.
      if (!dirHasMeta && !GLOB_META.test(body) && (anchored || body.includes("/"))) {
        const scopedPath = entry.dir ? `${entry.dir}/${body}` : body
        exactNegations.push({ path: scopedPath, isDir })
        continue
      }

      // An unanchored or wildcard negation at root can re-include any path in the workspace.
      if (!entry.dir) return []
      wildcardNegatedDirs.add(entry.dir)
      break
    }
  }

  const result = new Set<string>()

  for (const entry of entries) {
    // Skip emitting prunes for an ignore file whose own directory (or ancestor)
    // contains a wildcard/unanchored negation rule.
    if ([...wildcardNegatedDirs].some((dir) => entry.dir === dir || entry.dir.startsWith(`${dir}/`))) {
      continue
    }

    // The ignore file's own directory is interpolated raw into the emitted globs.
    // If it contains glob metacharacters (e.g. a Next.js `[slug]` route), that glob
    // would prune the wrong tree — skip emitting for it (shouldIndex() still filters
    // those paths).
    const dirHasMeta = !!entry.dir && GLOB_META.test(entry.dir)
    for (const line of (entry.txt ?? "").split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) {
        continue
      }
      if (trimmed.startsWith("!")) {
        continue
      }

      const anchored = trimmed.startsWith("/")
      const withoutAnchor = anchored ? trimmed.slice(1) : trimmed
      const body = withoutAnchor.endsWith("/") ? withoutAnchor.slice(0, -1) : withoutAnchor
      if (!body) {
        continue
      }

      const scoped = entry.dir ? `${entry.dir}/${body}` : body
      if (GLOB_META.test(body) || dirHasMeta) {
        continue
      }

      const candidate =
        anchored || body.includes("/")
          ? scoped
          : entry.dir
            ? `${entry.dir}/**/${body}`
            : `**/${body}`

      // Drop any prune glob that could reach a negated path or wildcard-negated subtree,
      // while preserving prunes for all unrelated subtrees.
      if ([...wildcardNegatedDirs].some((dir) => intersectsSubtree(candidate, dir))) {
        continue
      }
      if (exactNegations.some((neg) => blocksExactNegation(candidate, neg))) {
        continue
      }

      result.add(candidate)
    }
  }

  return [...result]
}

class WorkspaceIgnore implements IgnoreMatcher {
  constructor(
    private readonly matcher: Ignore,
    private readonly watchGlobs: readonly string[] = [],
    private readonly ancestorPrefix = "",
  ) {}

  ignores(filePath: string): boolean {
    const rel = toPosix(path.normalize(filePath))
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
      return false
    }

    return this.matcher.ignores(this.ancestorPrefix ? `${this.ancestorPrefix}/${rel}` : rel)
  }

  watchIgnoreGlobs(): readonly string[] {
    return this.watchGlobs
  }
}

async function readAncestorEntries(ancestorRoot: string, relFromAncestor: string): Promise<Entry[]> {
  const segments = relFromAncestor.split("/").slice(0, -1)
  const dirs = [""]
  let current = ""
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment
    dirs.push(current)
  }

  const entries: Entry[] = []
  for (const dir of dirs) {
    const fullDir = dir ? path.join(ancestorRoot, dir) : ancestorRoot
    for (const name of files) {
      const txt = await read(path.join(fullDir, name))
      if (txt !== undefined) {
        entries.push({ dir, name, txt })
      }
    }
  }
  return entries
}

export async function loadIgnore(root: string, ancestorRoot?: string): Promise<IgnoreMatcher> {
  const relFromAncestor = ancestorRoot ? relative(ancestorRoot, root) : undefined
  // Pace ignore-file discovery and reads across simultaneously booting folder units
  // so multi-folder tabs do not stampede bind mounts (e.g. WSL2/Docker 9p) into EIO.
  const entries = await ScanScheduler.fsWalk(async () => {
    const paths = await withFsRetry(() =>
      glob("**/{.gitignore,.kilocodeignore}", {
        cwd: root,
        absolute: true,
        nodir: true,
        dot: true,
        ignore: discovery(),
        maxDepth: Infinity,
      }),
    )

    const readLimit = pLimit(IGNORE_READ_CONCURRENCY)
    return Promise.all(
      paths.map((filePath) =>
        readLimit(async () => {
          const rel = relative(root, filePath)
          if (!rel) {
            return
          }
          if (FileIgnore.match(rel)) {
            return
          }

          const dir = toPosix(path.dirname(rel))
          const name = path.basename(rel)
          if (!order.has(name as (typeof files)[number])) {
            return
          }

          const txt = await read(filePath)

          return {
            dir: dir === "." ? "" : dir,
            name,
            txt,
          }
        }),
      ),
    )
  })

  const sorted = entries
    .filter((entry): entry is Entry => Boolean(entry))
    .sort((left, right) => {
      const level = depth(left.dir) - depth(right.dir)
      if (level !== 0) {
        return level
      }
      const dir = left.dir.localeCompare(right.dir)
      if (dir !== 0) {
        return dir
      }
      return order.get(left.name as (typeof files)[number])! - order.get(right.name as (typeof files)[number])!
    })

  const matcher = ignore()
  if (ancestorRoot && relFromAncestor) {
    const ancestors = await readAncestorEntries(ancestorRoot, relFromAncestor)
    for (const entry of ancestors) {
      if (!entry.dir) {
        if (entry.txt?.trim()) matcher.add(entry.txt)
        matcher.add(entry.name)
      } else {
        if (entry.txt?.trim()) matcher.add(rules(entry.dir, entry.txt))
        matcher.add(`${entry.dir}/${entry.name}`)
      }
    }
    for (const entry of sorted) {
      const scopedDir = entry.dir ? `${relFromAncestor}/${entry.dir}` : relFromAncestor
      if (entry.txt?.trim()) matcher.add(rules(scopedDir, entry.txt))
      matcher.add(`${scopedDir}/${entry.name}`)
    }
    matcher.add([".gitignore", ".kilocodeignore", "**/.gitignore", "**/.kilocodeignore"])
    return new WorkspaceIgnore(matcher, pruneGlobs(sorted), relFromAncestor)
  }

  for (const entry of sorted) {
    if (!entry.dir) {
      if (entry.txt?.trim()) {
        matcher.add(entry.txt)
      }
      matcher.add(entry.name)
      continue
    }

    if (entry.txt?.trim()) {
      matcher.add(rules(entry.dir, entry.txt))
    }
    matcher.add(`${entry.dir}/${entry.name}`)
  }
  matcher.add([".gitignore", ".kilocodeignore", "**/.gitignore", "**/.kilocodeignore"])

  return new WorkspaceIgnore(matcher, pruneGlobs(sorted))
}
