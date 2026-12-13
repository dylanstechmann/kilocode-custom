import type { WorkspaceV2 } from "@opencode-ai/core/workspace" // kilocode_change
import { dispose } from "@/kilocode/effect/instance-registry" // kilocode_change

// kilocode_change start
export type DisposeReason = "config" | "dispose" | "shutdown"

type Disposer = (directory: string, workspaceID?: WorkspaceV2.ID, reason?: DisposeReason) => Promise<void>

const disposers = new Set<Disposer>()
const afterDisposers = new Set<Disposer>()

export function registerDisposer(disposer: Disposer) {
  disposers.add(disposer)
  return () => {
    disposers.delete(disposer)
  }
}

export function registerAfterDisposer(disposer: Disposer) {
  afterDisposers.add(disposer)
  return () => {
    afterDisposers.delete(disposer)
  }
}

export async function disposeInstance(
  directory: string,
  workspaceID?: WorkspaceV2.ID,
  reason: DisposeReason = "dispose",
) {
  await dispose(directory, workspaceID, async () => {
    await Promise.allSettled([...disposers].map((disposer) => disposer(directory, workspaceID, reason)))
    if (afterDisposers.size > 0) {
      await Promise.allSettled([...afterDisposers].map((disposer) => disposer(directory, workspaceID, reason)))
    }
  })
}
// kilocode_change end
