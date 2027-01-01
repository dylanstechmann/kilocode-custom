import type { Dirent } from "fs"
import fs from "fs/promises"
import path from "path"
import { Log } from "../../util/log"

const log = Log.create({ service: "directory-size" })

/**
 * Measures total file bytes and latest mtime under `dir` without following directory symlinks.
 * Returns zeroes when `dir` does not exist or cannot be read.
 */
export async function getDirectorySize(dir: string): Promise<{ bytes: number; mtimeMs: number }> {
  let bytes = 0
  let mtimeMs = 0
  try {
    const rootStat = await fs.stat(dir)
    mtimeMs = rootStat.mtimeMs
    if (!rootStat.isDirectory()) return { bytes: rootStat.size, mtimeMs }
  } catch (err) {
    log.debug("directory size root stat failed", { dir, err })
    return { bytes: 0, mtimeMs: 0 }
  }

  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: Dirent[]
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (err) {
      log.debug("directory size readdir failed", { dir: current, err })
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(full)
          bytes += st.size
          if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs
        } catch (err) {
          log.debug("directory size stat failed after concurrent unlink", { path: full, err })
        }
      }
    }
  }
  return { bytes, mtimeMs }
}

export async function measureDirectorySizeBytes(dir: string): Promise<number> {
  return (await getDirectorySize(dir)).bytes
}
