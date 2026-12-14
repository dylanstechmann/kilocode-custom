import { createSignal } from "solid-js"

export interface AgentManagerSettingsOpenOptions {
  tab?: string
  subtab?: string
  focus?: string
  projectId?: string
  search?: boolean
}

export interface AgentManagerSettingsStateDeps {
  canOpen?: () => boolean
  onOpen?: () => void
  onClose?: () => void
  onTabChanged?: (tab: string) => void
}

/**
 * Manages inline per-tab Settings view state inside Agent Manager.
 * Mirrors the sidebar's navigate/action protocol so settings triggers inside
 * Agent Manager stay scoped to the active Agent Manager tab instead of jumping
 * out to the sidebar.
 */
export function createAgentManagerSettingsState(deps: AgentManagerSettingsStateDeps = {}) {
  const [open, setOpen] = createSignal(false)
  const [globeOpen, setGlobeOpen] = createSignal(false)
  const [tab, setTab] = createSignal<string | undefined>()
  const [subtab, setSubtab] = createSignal<string | undefined>()
  const [focus, setFocus] = createSignal<{ token: number; value: string } | undefined>()
  const [projectId, setProjectId] = createSignal<string | undefined>()
  const [search, setSearch] = createSignal(0)

  const openSettings = (opts?: AgentManagerSettingsOpenOptions) => {
    if (deps.canOpen && !deps.canOpen()) return
    deps.onOpen?.()
    if (opts?.tab) setTab(opts.tab)
    setSubtab(opts?.subtab)
    if (opts?.focus) setFocus((prev) => ({ token: (prev?.token ?? 0) + 1, value: opts.focus! }))
    setProjectId(opts?.projectId)
    setGlobeOpen(false)
    setOpen(true)
    if (opts?.search) setSearch((count) => count + 1)
    if (opts?.tab) deps.onTabChanged?.(opts.tab)
  }

  const openGlobe = () => {
    if (deps.canOpen && !deps.canOpen()) return
    deps.onOpen?.()
    setOpen(false)
    setGlobeOpen(true)
  }

  /** Hide settings & globe silently when switching to another Agent Manager surface (history, terminal, diff, etc.). */
  const hideSettings = () => {
    setOpen(false)
    setGlobeOpen(false)
  }

  /** Close settings explicitly via Back / toggle and restore chat focus. */
  const closeSettings = () => {
    if (!open()) return
    setOpen(false)
    deps.onClose?.()
  }

  const closeGlobe = () => {
    if (!globeOpen()) return
    setGlobeOpen(false)
    deps.onClose?.()
  }

  const toggleSettings = () => {
    if (open()) closeSettings()
    else openSettings()
  }

  const toggleGlobe = () => {
    if (globeOpen()) closeGlobe()
    else openGlobe()
  }

  const clearAgentBehaviour = () => {
    setSubtab(undefined)
    setFocus(undefined)
  }

  const handleMessage = (message: unknown): boolean => {
    if (!message || typeof message !== "object") return false
    const msg = message as {
      type?: unknown
      view?: unknown
      action?: unknown
      tab?: unknown
      subtab?: unknown
      focus?: unknown
      projectId?: unknown
    }
    if (msg.type === "navigate" && msg.view === "settings") {
      openSettings({
        tab: typeof msg.tab === "string" ? msg.tab : undefined,
        subtab: typeof msg.subtab === "string" ? msg.subtab : undefined,
        focus: typeof msg.focus === "string" ? msg.focus : undefined,
        projectId: typeof msg.projectId === "string" ? msg.projectId : undefined,
      })
      return true
    }
    if (msg.type === "navigate" && msg.view === "globe") {
      openGlobe()
      return true
    }
    if (msg.type === "action" && msg.action === "settingsButtonClicked") {
      toggleSettings()
      return true
    }
    if (msg.type === "action" && msg.action === "globeButtonClicked") {
      toggleGlobe()
      return true
    }
    if (msg.type === "action" && msg.action === "focusSettingsSearch") {
      openSettings({ search: true })
      return true
    }
    return false
  }

  return {
    open,
    globeOpen,
    tab,
    setTab,
    subtab,
    focus,
    projectId,
    search,
    openSettings,
    openGlobe,
    hideSettings,
    closeSettings,
    closeGlobe,
    toggleSettings,
    toggleGlobe,
    clearAgentBehaviour,
    handleMessage,
  }
}
