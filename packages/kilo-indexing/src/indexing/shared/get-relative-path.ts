import type { Stats } from "fs"
import { lstat, realpath, stat } from "fs/promises"
import path from "path"
import { withFsRetry } from "./fs-retry"

/**
 * Generates a normalized absolute path from a given file path and workspace root.
 * Handles path resolution and normalization to ensure consistent absolute paths.
 *
 * @param filePath - The file path to normalize (can be relative or absolute)
 * @param workspaceRoot - The root directory of the workspace (required)
 * @returns The normalized absolute path
 */
export function generateNormalizedAbsolutePath(filePath: string, workspaceRoot: string): string {
  // Resolve the path to make it absolute if it's relative
  const resolvedPath = path.resolve(workspaceRoot, filePath)
  // Normalize to handle any . or .. segments and duplicate slashes
  return path.normalize(resolvedPath)
}

/**
 * Generates a relative file path from a normalized absolute path and workspace root.
 * Ensures consistent relative path generation across different platforms.
 *
 * @param normalizedAbsolutePath - The normalized absolute path to convert
 * @param workspaceRoot - The root directory of the workspace (required)
 * @returns The relative path from workspaceRoot to the file
 */
export function generateRelativeFilePath(normalizedAbsolutePath: string, workspaceRoot: string): string {
  // Generate the relative path
  const relativePath = path.relative(workspaceRoot, normalizedAbsolutePath)
  // Normalize to ensure consistent path separators
  return path.normalize(relativePath)
}

/**
 * Generates a relative path that is safe to pass to ignore().ignores().
 *
 * ignore() only accepts paths that are strictly relative to workspaceRoot.
 * It rejects ".", empty, absolute, and parent-prefixed paths.
 */
export function generateRelativeIgnorePath(normalizedAbsolutePath: string, workspaceRoot: string): string | undefined {
  const relativePath = generateRelativeFilePath(normalizedAbsolutePath, workspaceRoot)
  if (!relativePath || relativePath === ".") return
  if (path.isAbsolute(relativePath)) return
  if (relativePath === "..") return
  if (relativePath.startsWith(`..${path.sep}`)) return
  return relativePath
}

/**
 * Resolve `filePath` via `lstat` + unconditional `realpath` and verify the resolved
 * target stays strictly inside `realWorkspace` and is a regular file.
 * Unconditional `realpath` blocks both direct file symlinks AND ancestor-directory symlinks.
 */
export async function resolveContainedWorkspaceFile(
  filePath: string,
  realWorkspace: string,
): Promise<{ ok: true; realPath: string; stats: Stats } | { ok: false; reason: string }> {
  const lstats = await withFsRetry(() => lstat(filePath))
  const realTarget = await withFsRetry(() => realpath(filePath))
  const contained = path.relative(realWorkspace, realTarget)
  if (
    !contained ||
    contained === "." ||
    contained === ".." ||
    contained.startsWith(`..${path.sep}`) ||
    path.isAbsolute(contained)
  ) {
    return { ok: false, reason: "Symlink resolves outside workspace" }
  }
  const fileStat = lstats.isSymbolicLink() ? await withFsRetry(() => stat(realTarget)) : lstats
  if (!fileStat.isFile()) {
    return { ok: false, reason: "Path is not a regular file" }
  }
  return { ok: true, realPath: realTarget, stats: fileStat }
}
