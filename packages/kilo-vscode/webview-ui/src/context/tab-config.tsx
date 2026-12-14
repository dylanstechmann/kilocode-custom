import { createContext, createEffect, createMemo, createSignal, onCleanup, useContext } from "solid-js"
import type { Accessor, ParentComponent } from "solid-js"
import { ToolApprovalVisibilityProvider } from "@kilocode/kilo-ui/tool-approval"
import { ConfigContext, useConfig } from "./config"
import { DisplayContext, useDisplay } from "./display"
import { useLocalTabs } from "./local-tabs"
import { useSession } from "./session"
import { useVSCode } from "./vscode"
import { COMPOSER } from "./session-model-store"
import { hasTabSettingsOverride } from "./session-tab-settings-state"
import { mergeTabSettingsPatch, resolveActiveTabId, resolveTabConfig, resolveTabTitle } from "./tab-config-utils"
import type { Config, ExtensionMessage, ReasoningDisplay } from "../types/messages"
import { deepMerge } from "../utils/config-utils"
import { resolveReasoningDisplay } from "../utils/reasoning-display"
import { applyFontSize, clampFontSize } from "../font-size"
import { parseModelString } from "../../../src/shared/provider-model"

export interface TabConfigMetaValue {
  isPerTab: boolean
  tabId: Accessor<string>
  tabTitle: Accessor<string>
  hasOverrides: Accessor<boolean>
  resetTabSettings: () => void
  /** Persist shared global-only fields (such as stored embedding provider credentials) to global config. */
  saveSharedGlobalConfig: (partial: Partial<Config>) => void
  /** Direct read access to the imported global/workspace base config. */
  importedBaseConfig: Accessor<Config>
}

export interface TabConfigProviderProps {
  /** Optional explicit pending tab ID for surfaces mounted outside LocalTabsProvider (e.g. Agent Manager). */
  pendingTabId?: Accessor<string | undefined>
}

const TabConfigMetaContext = createContext<TabConfigMetaValue>()

export const TabConfigProvider: ParentComponent<TabConfigProviderProps> = (props) => {
  const outer = useConfig()
  const outerDisplay = useDisplay()
  const session = useSession()
  const tabs = useLocalTabs()
  const vscode = useVSCode()

  // Unsaved staged drafts are isolated per tab ID so switching tabs never leaks edits.
  const [configDrafts, setConfigDrafts] = createSignal<Record<string, Partial<Config>>>({})
  const [settingsDrafts, setSettingsDrafts] = createSignal<Record<string, Record<string, unknown>>>({})

  const dropDrafts = (id: string) => {
    setConfigDrafts((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    setSettingsDrafts((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  // Carry any unsaved staged tab drafts across draft-to-session promotion (including COMPOSER drafts)
  // and drop drafts when sessions are deleted or pending tabs are closed.
  const unsubSessionMessages = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type === "sessionCreated" && message.draftID) {
      const from = message.draftID
      const to = message.session.id
      const allowComposerFallback = !/^(?:sidebar-)?pending:/.test(from)
      setConfigDrafts((prev) => {
        const source = from in prev ? from : allowComposerFallback && COMPOSER in prev ? COMPOSER : undefined
        if (!source) return prev
        const next = { ...prev, [to]: prev[source]! }
        delete next[source]
        return next
      })
      setSettingsDrafts((prev) => {
        const source = from in prev ? from : allowComposerFallback && COMPOSER in prev ? COMPOSER : undefined
        if (!source) return prev
        const next = { ...prev, [to]: prev[source]! }
        delete next[source]
        return next
      })
      return
    }
    if (message.type === "sessionDeleted") {
      dropDrafts(message.sessionID)
    }
  })
  const onTabClosed = (event: Event) => {
    const id = (event as CustomEvent<{ id?: unknown }>).detail?.id
    if (typeof id === "string" && id) dropDrafts(id)
  }
  window.addEventListener("kilo:tab-closed", onTabClosed)
  onCleanup(() => {
    unsubSessionMessages()
    window.removeEventListener("kilo:tab-closed", onTabClosed)
  })

  const tabId = createMemo(() =>
    resolveActiveTabId({
      currentSessionID: session.currentSessionID(),
      pendingTabId: props.pendingTabId?.(),
      localPendingTabId: tabs?.pending(),
      draftSessionID: session.draftSessionID(),
    }),
  )

  const tabTitle = createMemo(() => resolveTabTitle(tabId(), session.sessions()))

  const savedTab = createMemo(() => session.tabSettings(tabId()))
  const currentConfigDraft = createMemo(() => configDrafts()[tabId()] ?? {})
  const currentSettingsDraft = createMemo(() => settingsDrafts()[tabId()] ?? {})

  const indexingOverride = createMemo(() => session.sessionIndexing(tabId()))

  const config = createMemo<Config>(() =>
    resolveTabConfig({
      base: outer.config(),
      saved: savedTab()?.config,
      draft: currentConfigDraft(),
      indexingOverride: indexingOverride(),
    }),
  )

  // Present this tab's effective config for controls that read globalConfig/projectConfig
  // so no settings tab silently edits global files behind the user's back.
  const globalConfig = config
  const projectConfig = config

  const settings = createMemo<Record<string, unknown>>(() => ({
    ...outer.settings(),
    ...(savedTab()?.settings ?? {}),
    ...currentSettingsDraft(),
  }))

  const isDirty = createMemo(
    () =>
      Object.keys(currentConfigDraft()).length > 0 ||
      Object.keys(currentSettingsDraft()).length > 0,
  )

  const hasOverrides = createMemo(() => hasTabSettingsOverride(savedTab()) || isDirty())

  const updateConfig = (partial: Partial<Config>) => {
    const id = tabId()
    setConfigDrafts((prev) => ({
      ...prev,
      [id]: deepMerge((prev[id] ?? {}) as Config, partial),
    }))
  }

  const updateSetting = (key: string, value: unknown) => {
    const id = tabId()
    setSettingsDrafts((prev) => ({
      ...prev,
      [id]: { ...(prev[id] ?? {}), [key]: value },
    }))
  }

  const applySetting = (key: string, value: unknown) => {
    const id = tabId()
    const next = mergeTabSettingsPatch(savedTab(), undefined, { [key]: value })
    session.setTabSettings(next, id)
    setSettingsDrafts((prev) => {
      const existing = prev[id]
      if (!existing || !(key in existing)) return prev
      const copy = { ...existing }
      delete copy[key]
      const updated = { ...prev }
      if (Object.keys(copy).length === 0) delete updated[id]
      else updated[id] = copy
      return updated
    })
  }

  const saveConfig = () => {
    const id = tabId()
    const cfgDraft = currentConfigDraft()
    const uiDraft = currentSettingsDraft()
    if (Object.keys(cfgDraft).length === 0 && Object.keys(uiDraft).length === 0) return

    const next = mergeTabSettingsPatch(savedTab(), cfgDraft, uiDraft)
    session.setTabSettings(next, id)

    // Keep composer selectors synchronized when ModelsTab edits model/subagent_model for this tab.
    if ("subagent_model" in cfgDraft) {
      const parsed = parseModelString(cfgDraft.subagent_model ?? undefined)
      session.selectSubagentModel(parsed?.providerID ?? "", parsed?.modelID ?? "", id)
    }
    if ("model" in cfgDraft && typeof cfgDraft.model === "string") {
      const parsed = parseModelString(cfgDraft.model)
      if (parsed) session.selectModel(parsed.providerID, parsed.modelID, id)
    }

    setConfigDrafts((prev) => {
      if (!(id in prev)) return prev
      const copy = { ...prev }
      delete copy[id]
      return copy
    })
    setSettingsDrafts((prev) => {
      if (!(id in prev)) return prev
      const copy = { ...prev }
      delete copy[id]
      return copy
    })
  }

  const discardConfig = () => {
    const id = tabId()
    setConfigDrafts((prev) => {
      if (!(id in prev)) return prev
      const copy = { ...prev }
      delete copy[id]
      return copy
    })
    setSettingsDrafts((prev) => {
      if (!(id in prev)) return prev
      const copy = { ...prev }
      delete copy[id]
      return copy
    })
  }

  const resetTabSettings = () => {
    const id = tabId()
    discardConfig()
    session.setTabSettings(null, id)
  }

  const saveSharedGlobalConfig = (partial: Partial<Config>) => {
    outer.updateGlobalConfig(partial)
    outer.saveConfig()
  }

  // Per-tab Display overrides layered on top of outer DisplayProvider
  const reasoningDisplay = createMemo<ReasoningDisplay>(() => resolveReasoningDisplay(config()))
  const fontSize = createMemo(() => {
    const tabFont = settings().fontSize
    if (typeof tabFont === "number" && Number.isFinite(tabFont)) return clampFontSize(tabFont)
    return outerDisplay.fontSize()
  })
  const throughputVisible = createMemo(() => {
    const override = settings().showTokenThroughput
    if (typeof override === "boolean") return override
    return outerDisplay.throughputVisible()
  })
  const autoApprovalReasonVisible = createMemo(() => {
    const override = settings().showAutoApprovalReason
    if (typeof override === "boolean") return override
    return outerDisplay.autoApprovalReasonVisible()
  })

  createEffect(() => {
    applyFontSize(fontSize())
  })

  const configValue = {
    ...outer,
    config,
    globalConfig,
    projectConfig,
    globalDraft: currentConfigDraft,
    settings,
    isDirty,
    saving: () => false,
    saveError: outer.saveError,
    clearSaveError: outer.clearSaveError,
    updateConfig,
    updateGlobalConfig: updateConfig,
    updateProjectConfig: updateConfig,
    updateSetting,
    applySetting,
    saveConfig,
    discardConfig,
  }

  const displayValue = {
    reasoningDisplay,
    setReasoningDisplay: (mode: ReasoningDisplay) => updateConfig({ reasoning_display: mode }),
    fontSize,
    setFontSize: (size: number) => applySetting("fontSize", clampFontSize(size)),
    throughputVisible,
    autoApprovalReasonVisible,
  }

  const metaValue: TabConfigMetaValue = {
    isPerTab: true,
    tabId,
    tabTitle,
    hasOverrides,
    resetTabSettings,
    saveSharedGlobalConfig,
    importedBaseConfig: outer.config,
  }

  return (
    <TabConfigMetaContext.Provider value={metaValue}>
      <ConfigContext.Provider value={configValue}>
        <DisplayContext.Provider value={displayValue}>
          <ToolApprovalVisibilityProvider value={autoApprovalReasonVisible}>
            {props.children}
          </ToolApprovalVisibilityProvider>
        </DisplayContext.Provider>
      </ConfigContext.Provider>
    </TabConfigMetaContext.Provider>
  )
}

export function useTabConfig(): TabConfigMetaValue | undefined {
  return useContext(TabConfigMetaContext)
}
