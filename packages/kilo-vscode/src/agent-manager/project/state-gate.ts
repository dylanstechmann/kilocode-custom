/**
 * Messages that mutate or read a project's persisted state and therefore must
 * wait for that project's state to load before dispatch.
 */
export const STATE_GATED = new Set<string>([
  "agentManager.createWorktree",
  "agentManager.updateFromBase",
  "agentManager.promoteSession",
  "agentManager.createMultiVersion",
  "agentManager.deleteWorktree",
  "agentManager.removeStaleWorktree",
  "agentManager.restoreWorktree",
  "agentManager.cleanOrphanDirectories",
  "agentManager.openLocally",
  "agentManager.openSessionLocally",
  "agentManager.addSessionToWorktree",
  "agentManager.closeSession",
  "agentManager.persistSession",
  "agentManager.forgetSession",
  "agentManager.renameWorktree",
  "agentManager.requestBranches",
  "agentManager.importFromBranch",
  "agentManager.importFromPR",
  "agentManager.importExternalWorktree",
  "agentManager.importAllExternalWorktrees",
  "agentManager.setTabOrder",
  "agentManager.setPinnedTabs",
  "agentManager.setWorktreeOrder",
  "agentManager.setSessionsCollapsed",
  "agentManager.setSidebarCollapsed",
  "agentManager.setReviewDiffStyle",
  "agentManager.setDefaultBaseBranch",
  "agentManager.createSection",
  "agentManager.renameSection",
  "agentManager.deleteSection",
  "agentManager.setSectionColor",
  "agentManager.toggleSectionCollapsed",
  "agentManager.moveToSection",
  "agentManager.moveSection",
  "agentManager.setWorktreePinned",
  "agentManager.browser.open",
  "agentManager.browser.refresh",
  "agentManager.browser.back",
  "agentManager.browser.forward",
  "agentManager.browser.close",
  "agentManager.browser.state",
  "agentManager.browser.inspect",
  "agentManager.browser.input",
  "agentManager.browser.devtools",
])

/**
 * Whether an inbound Agent Manager webview message requires a resolved
 * `ProjectContext` before dispatch. Messages that carry an explicit `projectId`
 * (unknown project) or belong to the Agent Manager project/worktree protocol
 * must fail closed when no context is available; generic KiloProvider messages
 * (settings, config, indexing, providers, etc.) pass through even in a
 * zero-project window.
 */
export function requiresProjectContext(m: { type?: unknown; projectId?: unknown }): boolean {
  if (typeof m.projectId === "string") return true
  if (typeof m.type !== "string") return true
  return m.type.startsWith("agentManager.") || m.type === "continueInWorktree"
}

/**
 * Fallback handler for `AgentManagerProvider.onMessage` when `messageProject`
 * resolves no context (unknown `projectId` or zero active projects).
 */
export function fallbackWithoutProject(
  m: { type?: unknown; projectId?: unknown },
  msg: Record<string, unknown>,
  log: (...args: unknown[]) => void,
): Record<string, unknown> | null {
  if (!requiresProjectContext(m)) return msg
  log(`dropping ${String(m.type)}: message targets an unknown project`)
  return null
}
