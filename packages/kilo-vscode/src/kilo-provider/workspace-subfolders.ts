import { readdir } from "fs/promises"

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
 * per-conversation indexing scope picker.
 */
export async function listWorkspaceSubfolders(root: string): Promise<string[]> {
  if (!root) return []
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith(".") && !IGNORED_SUBFOLDERS.has(entry.name),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}
