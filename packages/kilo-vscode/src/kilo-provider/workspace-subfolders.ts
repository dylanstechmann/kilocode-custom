import { readdir } from "fs/promises"
import { ignoredWorkspaceFolders } from "@kilocode/kilo-indexing/root-ignore"

const IGNORED_SUBFOLDERS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "venv",
  "__pycache__",
  "vendor",
  "coverage",
])

/**
 * Lists top-level visible subdirectories of a workspace directory for the
 * per-conversation indexing scope picker. Folders excluded by the workspace root
 * `.kilocodeignore`/`.gitignore` are hidden because indexing them would only produce empty stores.
 */
export async function listWorkspaceSubfolders(root: string): Promise<string[]> {
  if (!root) return []
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const folders = entries
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith(".") && !IGNORED_SUBFOLDERS.has(entry.name),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
    const ignored = await ignoredWorkspaceFolders(root, folders).catch(() => new Set<string>())
    return folders.filter((name) => !ignored.has(name))
  } catch {
    return []
  }
}
