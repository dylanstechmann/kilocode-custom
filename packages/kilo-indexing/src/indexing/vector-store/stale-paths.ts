import fs from "fs/promises"
import path from "path"
import pLimit from "p-limit"
import { FileIgnore } from "../../file/ignore"
import { loadIgnore } from "../shared/load-ignore"

const STAT_CONCURRENCY = 16

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

function isOutside(unitDir: string, candidate: string): boolean {
  const rel = path.relative(unitDir, candidate)
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
}

/**
 * Returns the exact stored `filePath` values that are ignored, missing on disk, or escape `unitDir`.
 * Runs filesystem checks outside any LanceDB/native lock.
 */
export async function findStaleVectorPaths(
  filePaths: Iterable<string>,
  opts: { unitDir: string; ancestorRoot?: string },
): Promise<string[]> {
  const unitDir = path.resolve(opts.unitDir)
  const ignore = await loadIgnore(unitDir, opts.ancestorRoot)
  const statLimiter = pLimit(STAT_CONCURRENCY)
  const stale = new Set<string>()

  await Promise.all(
    [...new Set(filePaths)].map((relRaw) =>
      statLimiter(async () => {
        const posixRel = toPosix(relRaw).replace(/^\.\//, "")
        const absPath = path.resolve(unitDir, posixRel)
        if (isOutside(unitDir, absPath) || FileIgnore.match(posixRel) || ignore.ignores(posixRel)) {
          stale.add(relRaw)
          return
        }
        if (!(await pathExists(absPath))) stale.add(relRaw)
      }),
    ),
  )

  return [...stale]
}

/**
 * Returns hash-cache keys (absolute file paths) that are outside `unitDir`, ignored, or missing on disk.
 */
export async function findStaleCacheKeys(
  cache: Record<string, unknown>,
  opts: { unitDir: string; ancestorRoot?: string },
): Promise<string[]> {
  const unitDir = path.resolve(opts.unitDir)
  const ignore = await loadIgnore(unitDir, opts.ancestorRoot)
  const statLimiter = pLimit(STAT_CONCURRENCY)
  const stale: string[] = []

  await Promise.all(
    Object.keys(cache).map((key) =>
      statLimiter(async () => {
        const rel = toPosix(path.relative(unitDir, key))
        const outside = rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)
        if (outside || FileIgnore.match(rel) || ignore.ignores(rel) || !(await pathExists(key))) {
          stale.push(key)
        }
      }),
    ),
  )

  return stale
}
