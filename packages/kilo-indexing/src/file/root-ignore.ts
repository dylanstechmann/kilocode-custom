import { readFile } from "fs/promises"
import path from "path"
import ignore, { type Ignore } from "ignore"
import { withFsRetry } from "../indexing/shared/fs-retry"

const names = [".gitignore", ".kilocodeignore"] as const

/**
 * Reads only the root-level ignore files (never walks the tree), so it is cheap enough to call
 * on every status request and every time a folder picker opens.
 */
export async function loadRootIgnore(root: string): Promise<Ignore> {
  const matcher = ignore()
  for (const name of names) {
    const text = await withFsRetry(() => readFile(path.join(root, name), "utf8")).catch(() => undefined)
    if (text?.trim()) matcher.add(text)
  }
  return matcher
}

/** Subset of `folders` (workspace-relative paths) that the root ignore files exclude. */
export async function ignoredWorkspaceFolders(root: string, folders: readonly string[]): Promise<Set<string>> {
  const result = new Set<string>()
  if (!root || folders.length === 0) return result
  const matcher = await loadRootIgnore(root)
  for (const folder of folders) {
    const rel = folder.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
    if (!rel) continue
    if (matcher.ignores(`${rel}/`)) result.add(folder)
  }
  return result
}
