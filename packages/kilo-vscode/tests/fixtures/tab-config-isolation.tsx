import assert from "node:assert/strict"
import { Window } from "happy-dom"

const window = new Window({ url: "https://kilo.test" })
const errors: unknown[] = []
window.addEventListener("error", (event) => errors.push(event.error))
Object.defineProperty(window, "origin", { value: window.location.origin })
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  HTMLButtonElement: window.HTMLButtonElement,
  HTMLInputElement: window.HTMLInputElement,
  HTMLHeadElement: window.HTMLHeadElement,
  CustomEvent: window.CustomEvent,
  MouseEvent: window.MouseEvent,
  MessageEvent: window.MessageEvent,
  KeyboardEvent: window.KeyboardEvent,
  InputEvent: window.InputEvent,
  FocusEvent: window.FocusEvent,
  Event: window.Event,
  Element: window.Element,
  SVGElement: window.SVGElement,
  Node: window.Node,
  NodeFilter: window.NodeFilter,
  MutationObserver: window.MutationObserver,
  ResizeObserver: window.ResizeObserver,
  IntersectionObserver: window.IntersectionObserver,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
})

let savedState: Record<string, unknown> | undefined = undefined
const postedMessages: Array<Record<string, unknown>> = []
Object.defineProperty(globalThis, "acquireVsCodeApi", {
  value: () => ({
    postMessage: (msg: Record<string, unknown>) => {
      postedMessages.push(msg)
    },
    getState: () => savedState,
    setState: (next: Record<string, unknown>) => {
      savedState = next
    },
  }),
})

const { render } = await import("solid-js/web")
const { Show, createSignal } = await import("solid-js")
const { DialogProvider } = await import("@kilocode/kilo-ui/context/dialog")
const { VSCodeProvider } = await import("../../webview-ui/src/context/vscode")
const { LanguageProvider } = await import("../../webview-ui/src/context/language")
const { ServerContext } = await import("../../webview-ui/src/context/server")
const { ProviderContext } = await import("../../webview-ui/src/context/provider")
const { ConfigContext, useConfig } = await import("../../webview-ui/src/context/config")
const { DisplayContext, useDisplay } = await import("../../webview-ui/src/context/display")
const { SessionContext } = await import("../../webview-ui/src/context/session")
const { IndexingProvider, useIndexing } = await import("../../webview-ui/src/context/indexing")
const { KiloEmbeddingModelsContext } = await import("../../webview-ui/src/context/kilo-embedding-models")
const { MemoryContext } = await import("../../webview-ui/src/context/memory")
const { SpeechToTextModelsContext } = await import("../../webview-ui/src/context/speech-to-text-models")
const { LocalTabsProvider, useLocalTabs } = await import("../../webview-ui/src/context/local-tabs")
const { TabConfigProvider, useTabConfig } = await import("../../webview-ui/src/context/tab-config")
const { SessionTabStrip } = await import("../../webview-ui/src/components/chat/SessionTabStrip")
const { default: Settings } = await import("../../webview-ui/src/components/settings/Settings")
const { default: ContextTab } = await import("../../webview-ui/src/components/settings/ContextTab")
const { default: IndexingTab } = await import("../../webview-ui/src/components/settings/IndexingTab")
const { default: OpenRouterRoutingSection } = await import(
  "../../webview-ui/src/components/settings/OpenRouterRoutingSection"
)
const { default: GlobeView } = await import("../../webview-ui/src/components/globe/GlobeView")
const { COMPOSER } = await import("../../webview-ui/src/context/session-model-store")
const { post } = await import("../../webview-ui/src/utils/webview-message")
const { createRoot, createMemo } = await import("solid-js")
const { createStore, produce } = await import("solid-js/store")
const { getSessionIndexing, getSessionIndexingRequest } = await import(
  "../../webview-ui/src/context/session-indexing-state"
)
const { getTabSettings, getTabSettingsRequest } = await import(
  "../../webview-ui/src/context/session-tab-settings-state"
)
const { getSubagentModel, getSubagentRequest } = await import("../../webview-ui/src/context/session-subagent-model")

function makeOuterMocks(opts: { initialSessions: Array<{ id: string; title?: string }>; initialCurrent?: string }) {
  const [currentSessionID, setCurrentSessionID] = createSignal<string | undefined>(opts.initialCurrent)
  const [draftSessionID, setDraftSessionID] = createSignal<string | undefined>(undefined)
  const [sessions] = createSignal(opts.initialSessions)
  const [tabSettingsMap, setTabSettingsMap] = createSignal<Record<string, any>>({})
  const [indexingMap, setIndexingMap] = createSignal<Record<string, any>>({})
  const [workspaceDir, setWorkspaceDir] = createSignal("/workspace")
  const [baseConfig] = createSignal({
    disabled_providers: [] as string[],
    compaction: { auto: true, threshold_percent: 80 },
    indexing: { enabled: true, includePaths: [] },
  })
  const [baseSettings] = createSignal<Record<string, unknown>>({ fontSize: 13 })

  const configValue: any = {
    config: baseConfig,
    globalConfig: baseConfig,
    projectConfig: baseConfig,
    globalDraft: () => ({}),
    settings: baseSettings,
    loading: () => false,
    isDirty: () => false,
    saving: () => false,
    saveError: () => null,
    clearSaveError: () => {},
    features: () => ({ indexing: true }),
    shortcuts: () => ({ bindings: {} }),
    updateConfig: () => {},
    updateGlobalConfig: () => {},
    updateProjectConfig: () => {},
    updateSetting: () => {},
    applySetting: () => {},
    saveConfig: () => {},
    discardConfig: () => {},
  }

  const displayValue: any = {
    reasoningDisplay: () => "expanded",
    setReasoningDisplay: () => {},
    fontSize: () => 13,
    setFontSize: () => {},
    throughputVisible: () => true,
    autoApprovalReasonVisible: () => true,
  }

  const sessionValue: any = {
    currentSessionID,
    setCurrentSessionID,
    draftSessionID,
    sessions,
    selectSession: (id: string) => {
      setCurrentSessionID(id)
      setDraftSessionID(id)
    },
    clearCurrentSession: () => {
      setCurrentSessionID(undefined)
      setDraftSessionID(undefined)
    },
    loadSessions: () => {},
    trackScopes: () => () => {},
    keepSessions: () => () => {},
    isSubmitting: () => false,
    activityFor: () => "idle",
    tabSettings: (id?: string) => tabSettingsMap()[id ?? currentSessionID() ?? COMPOSER] ?? null,
    setTabSettings: (next: any, id?: string) => {
      const key = id ?? currentSessionID() ?? COMPOSER
      setTabSettingsMap((prev) => {
        const copy = { ...prev }
        if (next === null) delete copy[key]
        else copy[key] = next
        return copy
      })
    },
    sessionIndexing: (id?: string) => indexingMap()[id ?? currentSessionID() ?? COMPOSER] ?? null,
    setSessionIndexing: (next: any, id?: string) => {
      const key = id ?? currentSessionID() ?? COMPOSER
      setIndexingMap((prev) => {
        const copy = { ...prev }
        if (next === null) delete copy[key]
        else copy[key] = next
        return copy
      })
    },
    agents: () => [],
    allStatusMap: () => ({}),
    selected: () => null,
    favoriteModels: () => [],
    recentModels: () => [],
    modelUsageHistory: () => ({}),
    selectModel: () => {},
    selectSubagentModel: () => {},
  }

  const serverValue: any = {
    isConnected: () => true,
    serverInfo: () => ({ port: 4096 }),
    connectionState: () => "connected",
    extensionVersion: () => "7.8.44-test",
    workspaceDirectory: workspaceDir,
    profileData: () => null,
  }

  const providerValue: any = {
    providers: () => ({}),
    connected: () => [],
    defaults: () => ({}),
    models: () => [],
    authStates: () => ({}),
    failures: () => [],
    loadFailed: () => false,
    kiloUnavailable: () => false,
    findModel: () => undefined,
  }

  const memoryValue: any = {
    status: () => null,
    enabled: () => false,
    loading: () => false,
    pending: () => false,
    error: () => null,
    totalTokens: () => 0,
    enable: () => {},
    disable: () => {},
    auto: () => {},
    inspect: () => {},
  }

  const sttValue: any = {
    models: () => [],
  }

  const embeddingValue: any = {
    catalog: () => ({ defaultModel: "", models: [] }),
  }

  return {
    configValue,
    displayValue,
    sessionValue,
    serverValue,
    providerValue,
    memoryValue,
    sttValue,
    embeddingValue,
    setCurrentSessionID,
    setDraftSessionID,
    setWorkspaceDir,
  }
}

// ---------------------------------------------------------------------------
// Scenario 1: TabConfigProvider mounted WITHOUT LocalTabsProvider (Agent Manager)
// ---------------------------------------------------------------------------
{
  const mocks = makeOuterMocks({
    initialSessions: [
      { id: "ses_a", title: "Worktree A" },
      { id: "ses_b", title: "Worktree B" },
      { id: "ses_promoted", title: "Promoted Draft" },
    ],
  })
  const [pendingTabId, setPendingTabId] = createSignal<string | undefined>(undefined)

  let api!: {
    tabConfig: ReturnType<typeof useTabConfig>
    config: ReturnType<typeof useConfig>
    display: ReturnType<typeof useDisplay>
  }

  const Probe = () => {
    api = {
      tabConfig: useTabConfig(),
      config: useConfig(),
      display: useDisplay(),
    }
    return <div data-testid="am-probe">{api.tabConfig?.tabId()}</div>
  }

  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <VSCodeProvider>
        <ConfigContext.Provider value={mocks.configValue}>
          <DisplayContext.Provider value={mocks.displayValue}>
            <SessionContext.Provider value={mocks.sessionValue}>
              <TabConfigProvider pendingTabId={pendingTabId}>
                <Probe />
              </TabConfigProvider>
            </SessionContext.Provider>
          </DisplayContext.Provider>
        </ConfigContext.Provider>
      </VSCodeProvider>
    ),
    root,
  )

  try {
    await window.happyDOM.waitUntilComplete()

    // Outside LocalTabsProvider with no session or pending tab -> safely falls back to COMPOSER
    assert.equal(api.tabConfig?.isPerTab, true)
    assert.equal(api.tabConfig?.tabId(), COMPOSER)
    assert.equal(api.tabConfig?.tabTitle(), "New Tab")
    // Imported base indexing is forced disabled per tab
    assert.equal(api.config.config().indexing?.enabled, false)

    // Pending Agent Manager tabs isolate unsaved drafts per pendingTabId
    setPendingTabId("pending:am-1")
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.tabConfig?.tabId(), "pending:am-1")
    api.config.updateConfig({ compaction: { threshold_percent: 45 } })
    assert.equal(api.config.isDirty(), true)
    assert.equal(api.config.config().compaction?.threshold_percent, 45)

    setPendingTabId("pending:am-2")
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.tabConfig?.tabId(), "pending:am-2")
    assert.equal(api.config.isDirty(), false)
    assert.equal(api.config.config().compaction?.threshold_percent, 80)

    // Switching back to pending:am-1 preserves its staged draft
    setPendingTabId("pending:am-1")
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.config.isDirty(), true)
    assert.equal(api.config.config().compaction?.threshold_percent, 45)

    // sessionCreated promotes unsaved draft from pending:am-1 -> ses_promoted
    post({ type: "sessionCreated", draftID: "pending:am-1", session: { id: "ses_promoted" } })
    mocks.setCurrentSessionID("ses_promoted")
    setPendingTabId(undefined)
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.tabConfig?.tabId(), "ses_promoted")
    assert.equal(api.tabConfig?.tabTitle(), "Promoted Draft")
    assert.equal(api.config.isDirty(), true)
    assert.equal(api.config.config().compaction?.threshold_percent, 45)

    // sessionDeleted drops unsaved draft for deleted session
    post({ type: "sessionDeleted", sessionID: "ses_promoted" })
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.config.isDirty(), false)
    assert.equal(api.config.config().compaction?.threshold_percent, 80)

    // Worktree sessions isolate disabled_providers and display overrides (fontSize) per tab
    mocks.setCurrentSessionID("ses_a")
    await window.happyDOM.waitUntilComplete()
    api.config.updateConfig({ disabled_providers: ["openai"] })
    api.config.saveConfig()
    api.display.setFontSize(16)
    await window.happyDOM.waitUntilComplete()
    assert.deepEqual(api.config.config().disabled_providers, ["openai"])
    assert.equal(api.display.fontSize(), 16)

    mocks.setCurrentSessionID("ses_b")
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.tabConfig?.tabTitle(), "Worktree B")
    assert.deepEqual(api.config.config().disabled_providers, [])
    assert.equal(api.display.fontSize(), 13)

    // Switching back to ses_a keeps ses_a's isolated overrides
    mocks.setCurrentSessionID("ses_a")
    await window.happyDOM.waitUntilComplete()
    assert.deepEqual(api.config.config().disabled_providers, ["openai"])
    assert.equal(api.display.fontSize(), 16)

    // COMPOSER draft promotes when sessionCreated carries a freshly minted non-pending UUID draftID
    mocks.setCurrentSessionID(undefined)
    setPendingTabId(undefined)
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.tabConfig?.tabId(), COMPOSER)
    api.config.updateConfig({ compaction: { threshold_percent: 33 } })
    assert.equal(api.config.isDirty(), true)
    post({ type: "sessionCreated", draftID: "minted-uuid-1234", session: { id: "ses_from_composer" } })
    mocks.setCurrentSessionID("ses_from_composer")
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.config.isDirty(), true)
    assert.equal(api.config.config().compaction?.threshold_percent, 33)
    // COMPOSER itself is clean afterwards so the next fresh tab does not inherit the old draft
    mocks.setCurrentSessionID(undefined)
    await window.happyDOM.waitUntilComplete()
    assert.equal(api.config.isDirty(), false)
    assert.equal(api.config.config().compaction?.threshold_percent, 80)
  } finally {
    dispose()
    root.remove()
  }
}

// ---------------------------------------------------------------------------
// Scenario 2: Sidebar SessionTabStrip + Tab Settings tab switching & draft isolation
// ---------------------------------------------------------------------------
{
  savedState = {
    sidebarSessionTabIDs: ["ses_alpha", "ses_beta"],
    sidebarActiveSessionTabID: "ses_alpha",
  }
  const mocks = makeOuterMocks({
    initialSessions: [
      { id: "ses_alpha", title: "Alpha Tab" },
      { id: "ses_beta", title: "Beta Tab" },
    ],
    initialCurrent: "ses_alpha",
  })

  let configApi!: ReturnType<typeof useConfig>
  let tabApi!: ReturnType<typeof useTabConfig>
  let setLocalTransient!: (value: string) => void

  const KeyedTabSettingsBody = () => {
    const [localInput, setLocalInput] = createSignal("")
    setLocalTransient = setLocalInput
    configApi = useConfig()
    return (
      <div data-testid="settings-body">
        <span data-testid="threshold">{String(configApi.config().compaction?.threshold_percent ?? "")}</span>
        <span data-testid="dirty">{String(configApi.isDirty())}</span>
        <span data-testid="local-input">{localInput()}</span>
      </div>
    )
  }

  const SettingsHost = () => {
    tabApi = useTabConfig()
    return (
      <div>
        <SessionTabStrip />
        <div data-testid="settings-badge">{tabApi?.tabTitle()}</div>
        <Show when={tabApi?.tabId() ?? "default"} keyed>
          {(_scope) => <KeyedTabSettingsBody />}
        </Show>
      </div>
    )
  }

  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <VSCodeProvider>
        <LanguageProvider>
          <ServerContext.Provider value={mocks.serverValue}>
            <ConfigContext.Provider value={mocks.configValue}>
              <DisplayContext.Provider value={mocks.displayValue}>
                <SessionContext.Provider value={mocks.sessionValue}>
                  <LocalTabsProvider>
                    <TabConfigProvider>
                      <SettingsHost />
                    </TabConfigProvider>
                  </LocalTabsProvider>
                </SessionContext.Provider>
              </DisplayContext.Provider>
            </ConfigContext.Provider>
          </ServerContext.Provider>
        </LanguageProvider>
      </VSCodeProvider>
    ),
    root,
  )

  try {
    await window.happyDOM.waitUntilComplete()

    const strip = root.querySelector('[data-component="session-tabs"]')
    assert.ok(strip, "SessionTabStrip renders above settings when multiple tabs are open")
    const tabButtons = Array.from(root.querySelectorAll<HTMLElement>('[role="tab"]'))
    assert.equal(tabButtons.length, 2, "renders both open tabs in the strip")
    assert.equal(root.querySelector('[data-testid="settings-badge"]')?.textContent, "Alpha Tab")

    // Stage an unsaved draft + set a local transient signal while on Alpha Tab
    configApi.updateConfig({ compaction: { threshold_percent: 42 } })
    setLocalTransient("typed-only-in-alpha")
    await window.happyDOM.waitUntilComplete()
    assert.equal(root.querySelector('[data-testid="threshold"]')?.textContent, "42")
    assert.equal(root.querySelector('[data-testid="dirty"]')?.textContent, "true")
    assert.equal(root.querySelector('[data-testid="local-input"]')?.textContent, "typed-only-in-alpha")

    // Click Beta Tab directly in SessionTabStrip
    tabButtons[1]!.click()
    await window.happyDOM.waitUntilComplete()
    assert.equal(tabApi?.tabId(), "ses_beta")
    assert.equal(root.querySelector('[data-testid="settings-badge"]')?.textContent, "Beta Tab")
    assert.equal(root.querySelector('[data-testid="threshold"]')?.textContent, "80")
    assert.equal(root.querySelector('[data-testid="dirty"]')?.textContent, "false")
    assert.equal(
      root.querySelector('[data-testid="local-input"]')?.textContent,
      "",
      "keyed remount resets transient local form state on tab switch",
    )

    // Click back to Alpha Tab: Alpha's staged unsaved draft is preserved cleanly without leaking into Beta
    tabButtons[0]!.click()
    await window.happyDOM.waitUntilComplete()
    assert.equal(tabApi?.tabId(), "ses_alpha")
    assert.equal(root.querySelector('[data-testid="settings-badge"]')?.textContent, "Alpha Tab")
    assert.equal(root.querySelector('[data-testid="threshold"]')?.textContent, "42")
    assert.equal(root.querySelector('[data-testid="dirty"]')?.textContent, "true")

    // Discarding Alpha's draft restores inherited default cleanly
    configApi.discardConfig()
    await window.happyDOM.waitUntilComplete()
    assert.equal(root.querySelector('[data-testid="threshold"]')?.textContent, "80")
    assert.equal(root.querySelector('[data-testid="dirty"]')?.textContent, "false")
  } finally {
    dispose()
    root.remove()
  }
}

// ---------------------------------------------------------------------------
// Scenario 3: Real <Settings /> + <SessionTabStrip /> focus stability, save bar,
//             pending tab close cleanup, and IndexingProvider workspace switch
// ---------------------------------------------------------------------------
{
  postedMessages.length = 0
  savedState = {
    sidebarSessionTabIDs: ["ses_alpha", "ses_beta"],
    sidebarActiveSessionTabID: "ses_alpha",
  }
  const mocks = makeOuterMocks({
    initialSessions: [
      { id: "ses_alpha", title: "Alpha Tab" },
      { id: "ses_beta", title: "Beta Tab" },
    ],
    initialCurrent: "ses_alpha",
  })

  const [searchReq, setSearchReq] = createSignal(0)
  let configApi!: ReturnType<typeof useConfig>
  let tabsApi!: ReturnType<typeof useLocalTabs>
  let indexingApi!: ReturnType<typeof useIndexing>

  const RealSettingsHost = () => {
    configApi = useConfig()
    tabsApi = useLocalTabs()
    indexingApi = useIndexing()
    return (
      <div style={{ display: "flex", "flex-direction": "column", height: "600px" }}>
        <SessionTabStrip />
        <div style={{ display: "flex", "flex-direction": "column", flex: 1, "min-height": 0 }}>
          <Settings tab="models" searchRequest={searchReq()} />
        </div>
      </div>
    )
  }

  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <DialogProvider>
        <VSCodeProvider>
          <LanguageProvider>
            <ServerContext.Provider value={mocks.serverValue}>
              <ProviderContext.Provider value={mocks.providerValue}>
                <ConfigContext.Provider value={mocks.configValue}>
                  <DisplayContext.Provider value={mocks.displayValue}>
                    <IndexingProvider>
                      <KiloEmbeddingModelsContext.Provider value={mocks.embeddingValue}>
                        <SpeechToTextModelsContext.Provider value={mocks.sttValue}>
                          <SessionContext.Provider value={mocks.sessionValue}>
                            <MemoryContext.Provider value={mocks.memoryValue}>
                              <LocalTabsProvider>
                                <TabConfigProvider>
                                  <RealSettingsHost />
                                </TabConfigProvider>
                              </LocalTabsProvider>
                            </MemoryContext.Provider>
                          </SessionContext.Provider>
                        </SpeechToTextModelsContext.Provider>
                      </KiloEmbeddingModelsContext.Provider>
                    </IndexingProvider>
                  </DisplayContext.Provider>
                </ConfigContext.Provider>
              </ProviderContext.Provider>
            </ServerContext.Provider>
          </LanguageProvider>
        </VSCodeProvider>
      </DialogProvider>
    ),
    root,
  )

  try {
    await window.happyDOM.waitUntilComplete()

    // Real Settings renders Tab Settings header + Alpha Tab badge
    assert.ok(root.textContent?.includes("Tab Settings"))
    assert.ok(root.textContent?.includes("Alpha Tab"))

    // Trigger Settings Search once (focusTick becomes 1), flush both Happy-DOM rAFs and the 50ms retry timer
    const searchInputBefore = root.querySelector<HTMLInputElement>('[data-component="settings-search"] input')
    assert.ok(searchInputBefore, "SettingsSearch input should mount inside Settings")
    setSearchReq(1)
    await window.happyDOM.waitUntilComplete()
    await new Promise((r) => setTimeout(r, 80))
    await window.happyDOM.waitUntilComplete()
    assert.equal(document.activeElement, searchInputBefore, "initial searchRequest focuses SettingsSearch")

    // Stage an unsaved edit on Alpha Tab and verify per-tab save bar appears
    configApi.updateConfig({ compaction: { threshold_percent: 35 } })
    await window.happyDOM.waitUntilComplete()
    assert.ok(
      root.querySelector(".settings-save-bar-label")?.textContent?.includes("Alpha Tab"),
      "save bar names the active tab",
    )

    // Blur search box, focus Beta tab button and click it — SettingsSearch must NOT remount or steal focus back!
    const tabButtons = Array.from(root.querySelectorAll<HTMLElement>('[data-component="session-tabs"] [role="tab"]'))
    assert.equal(tabButtons.length, 2)
    searchInputBefore.blur()
    tabButtons[1]!.focus()
    assert.notEqual(document.activeElement, searchInputBefore, "focus moved off SettingsSearch before switching tabs")
    const origFocus = searchInputBefore.focus.bind(searchInputBefore)
    let searchFocusCalls = 0
    searchInputBefore.focus = (...args: Parameters<HTMLElement["focus"]>) => {
      searchFocusCalls += 1
      return origFocus(...args)
    }
    tabButtons[1]!.click()
    await window.happyDOM.waitUntilComplete()
    await new Promise((r) => setTimeout(r, 80))
    await window.happyDOM.waitUntilComplete()

    const searchInputAfter = root.querySelector<HTMLInputElement>('[data-component="settings-search"] input')
    assert.equal(searchInputAfter, searchInputBefore, "switching tabs keeps SettingsSearch mounted")
    assert.equal(searchFocusCalls, 0, "switching tabs must not re-invoke SettingsSearch input.focus()")
    assert.notEqual(
      document.activeElement,
      searchInputAfter,
      "switching tabs after a prior search must not steal focus back into SettingsSearch",
    )
    assert.equal(root.querySelector(".settings-save-bar"), null, "Beta Tab has clean save bar")
    assert.ok(root.textContent?.includes("Beta Tab"))

    // Switch back to Alpha Tab — Alpha's staged save bar reappears cleanly
    tabButtons[0]!.click()
    await window.happyDOM.waitUntilComplete()
    assert.ok(
      root.querySelector(".settings-save-bar-label")?.textContent?.includes("Alpha Tab"),
      "returning to Alpha Tab restores Alpha's unsaved changes save bar",
    )

    // Add a pending tab, configure draft indexing + unsaved config draft, then close it
    const pendingId = tabsApi!.add()
    await window.happyDOM.waitUntilComplete()
    mocks.sessionValue.setSessionIndexing({ enabled: true, includePaths: ["uniStemCourseSimulators"] }, pendingId)
    configApi.updateConfig({ compaction: { threshold_percent: 22 } })
    await window.happyDOM.waitUntilComplete()
    assert.equal(configApi.isDirty(), true)

    postedMessages.length = 0
    tabsApi!.close(pendingId)
    await window.happyDOM.waitUntilComplete()
    assert.equal(mocks.sessionValue.sessionIndexing(pendingId), null, "closing pending tab clears indexing override")
    assert.ok(
      postedMessages.some(
        (m) => m.type === "requestIndexingStatus" && m.draftKey === pendingId && m.indexingOverride === null,
      ),
      "closing pending tab cancels backend activeDraftIndexing tracking",
    )

    // IndexingProvider clears stale subfolders on workspaceDirectoryChanged
    post({ type: "workspaceSubfoldersLoaded", root: "/workspace-a", folders: ["uniStemCourseSimulators"] })
    await window.happyDOM.waitUntilComplete()
    assert.equal(indexingApi.subfoldersLoaded(), true)
    assert.deepEqual(indexingApi.subfolders(), ["uniStemCourseSimulators"])

    post({ type: "workspaceDirectoryChanged", directory: "/workspace-b" })
    await window.happyDOM.waitUntilComplete()
    assert.equal(indexingApi.subfoldersLoaded(), false)
    assert.deepEqual(indexingApi.subfolders(), [])
    assert.equal(indexingApi.workspaceRoot(), "/workspace-b")
  } finally {
    dispose()
    root.remove()
  }
}

// ---------------------------------------------------------------------------
// Scenario 4: Rendered ContextTab, OpenRouterRoutingSection, IndexingTab, and
//             GlobeView Enter-commit, inline validation, ARIA, and error safety
// ---------------------------------------------------------------------------
{
  postedMessages.length = 0
  const mocks = makeOuterMocks({
    initialSessions: [{ id: "ses_ui", title: "UI Tab" }],
    initialCurrent: "ses_ui",
  })

  const typeAndPressEnter = (input: HTMLInputElement, value: string) => {
    input.value = value
    input.dispatchEvent(new window.InputEvent("input", { bubbles: true }))
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  }

  let configApi!: ReturnType<typeof useConfig>
  const Harness = () => {
    configApi = useConfig()
    return (
      <div>
        <div data-testid="ctx">
          <ContextTab />
        </div>
        <div data-testid="or">
          <OpenRouterRoutingSection />
        </div>
        <div data-testid="idx">
          <IndexingTab />
        </div>
        <div data-testid="globe">
          <GlobeView />
        </div>
      </div>
    )
  }

  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <DialogProvider>
        <VSCodeProvider>
          <LanguageProvider>
            <ServerContext.Provider value={mocks.serverValue}>
              <ProviderContext.Provider value={mocks.providerValue}>
                <ConfigContext.Provider value={mocks.configValue}>
                  <DisplayContext.Provider value={mocks.displayValue}>
                    <IndexingProvider>
                      <KiloEmbeddingModelsContext.Provider value={mocks.embeddingValue}>
                        <SpeechToTextModelsContext.Provider value={mocks.sttValue}>
                          <SessionContext.Provider value={mocks.sessionValue}>
                            <MemoryContext.Provider value={mocks.memoryValue}>
                              <TabConfigProvider>
                                <Harness />
                              </TabConfigProvider>
                            </MemoryContext.Provider>
                          </SessionContext.Provider>
                        </SpeechToTextModelsContext.Provider>
                      </KiloEmbeddingModelsContext.Provider>
                    </IndexingProvider>
                  </DisplayContext.Provider>
                </ConfigContext.Provider>
              </ProviderContext.Provider>
            </ServerContext.Provider>
          </LanguageProvider>
        </VSCodeProvider>
      </DialogProvider>
    ),
    root,
  )

  try {
    await window.happyDOM.waitUntilComplete()

    // 1. ContextTab: Enter commits valid limit & context window without throwing, and shows inline error on out-of-range
    const ctxInputs = Array.from(root.querySelectorAll<HTMLInputElement>('[data-testid="ctx"] input[type="number"]'))
    assert.equal(ctxInputs.length, 2, "ContextTab renders Auto Compaction Limit and Context Window numeric inputs")
    typeAndPressEnter(ctxInputs[0]!, "999")
    await window.happyDOM.waitUntilComplete()
    assert.ok(
      root.querySelector('[data-testid="ctx"]')?.textContent?.includes("between 1 and 100"),
      "ContextTab shows inline range error for out-of-range percentage",
    )
    assert.equal(configApi.config().compaction?.threshold_percent, 80, "invalid limit is not committed")

    typeAndPressEnter(ctxInputs[0]!, "25")
    await window.happyDOM.waitUntilComplete()
    assert.equal(configApi.config().compaction?.threshold_percent, 25, "Enter commits valid compaction limit")

    typeAndPressEnter(ctxInputs[1]!, "131072")
    await window.happyDOM.waitUntilComplete()
    assert.equal(configApi.config().compaction?.context_window, 131072, "Enter commits valid context window")

    // 2. OpenRouterRoutingSection: Enter commits Min Throughput and Provider Order without throwing
    const orTrigger = root.querySelector<HTMLElement>('[data-testid="or"] [data-slot="collapsible-trigger"]')
    assert.ok(orTrigger, "OpenRouter advanced routing collapsible trigger renders")
    orTrigger.click()
    await window.happyDOM.waitUntilComplete()
    const orInputs = Array.from(
      root.querySelectorAll<HTMLInputElement>('[data-testid="or"] input:not([type="checkbox"])'),
    )
    assert.equal(orInputs.length, 5, "OpenRouter advanced routing renders 2 numeric + 3 slug list text inputs")
    typeAndPressEnter(orInputs[0]!, "50")
    typeAndPressEnter(orInputs[2]!, "deepinfra, fireworks")
    await window.happyDOM.waitUntilComplete()
    const orRouting = (configApi.config().provider as Record<string, any> | undefined)?.openrouter?.options?.provider
    assert.equal(orRouting?.preferred_min_throughput, 50, "Enter commits min throughput")
    assert.deepEqual(orRouting?.order, ["deepinfra", "fireworks"], "Enter commits provider order")

    // 3. IndexingTab: shows loading subfolders state, commits Dimension on Enter, rejects invalid dimension, and labels SettingsRow selects
    assert.ok(
      root.querySelector('[data-testid="idx"]')?.textContent?.includes("Loading workspace subfolders"),
      "IndexingTab shows loading indicator before workspaceSubfoldersLoaded",
    )
    const idxDimRow = Array.from(
      root.querySelectorAll<HTMLElement>('[data-testid="idx"] [data-slot="settings-row"]'),
    ).find((row) => row.getAttribute("data-search-label")?.toLowerCase().includes("dimension"))
    const idxDimInput = idxDimRow?.querySelector<HTMLInputElement>("input")
    assert.ok(idxDimInput, "IndexingTab renders Dimension input")
    typeAndPressEnter(idxDimInput, "-5")
    await window.happyDOM.waitUntilComplete()
    assert.ok(
      idxDimRow?.textContent?.includes(">= 1"),
      "IndexingTab shows inline validation error for negative dimension",
    )
    typeAndPressEnter(idxDimInput, "2048")
    await window.happyDOM.waitUntilComplete()
    assert.equal(
      mocks.sessionValue.sessionIndexing("ses_ui")?.dimension,
      2048,
      "Enter commits valid IndexingTab dimension",
    )

    const idxSelectTriggers = Array.from(
      root.querySelectorAll<HTMLElement>('[data-testid="idx"] [data-slot="select-select-trigger"]'),
    )
    assert.ok(idxSelectTriggers.length >= 2, "IndexingTab renders Select controls inside SettingsRow")
    for (const trigger of idxSelectTriggers) {
      assert.ok(
        trigger.getAttribute("aria-labelledby") || trigger.getAttribute("aria-label"),
        "SettingsRow assigns programmatic accessible name to every unlabeled Select trigger",
      )
    }

    // 4. GlobeView: non-inverted Whole Workspace toggle, inline Dimension validation, drawer & DB list preservation on error
    const sampleDbs = [
      {
        id: "unit:app-1",
        name: "app",
        kind: "unit" as const,
        workspacePath: "/workspace/app",
        includePaths: ["app"],
        isWholeWorkspace: false,
        provider: "openai-compatible" as const,
        modelId: "qwen/qwen3-embedding-8b",
        dimension: 1024,
        complete: true,
        chunkCount: 100,
        fileCount: 10,
        diskBytes: 4096,
        updatedAt: Date.now(),
        inWorkspace: true,
        running: false,
        status: { state: "Complete" as const, message: "Indexed", processedFiles: 10, totalFiles: 10, percent: 100 },
      },
    ]
    post({
      type: "vectorDatabasesLoaded",
      workspacePath: "/workspace",
      lancedbDirectory: "/tmp/lancedb",
      totalDiskBytes: 4096,
      databases: sampleDbs,
    })
    await window.happyDOM.waitUntilComplete()
    assert.equal(
      root.querySelectorAll('[data-testid="globe"] .globe-card').length,
      1,
      "GlobeView renders initial DB card",
    )

    const createToggle = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-testid="globe"] button')).find(
      (btn) => btn.textContent?.includes("+ Create DB"),
    )
    assert.ok(createToggle, "GlobeView renders + Create DB button")
    createToggle.click()
    await window.happyDOM.waitUntilComplete()

    const wholeBtn = Array.from(
      root.querySelectorAll<HTMLButtonElement>('[data-testid="globe"] .globe-folder-chip'),
    ).find((btn) => btn.textContent?.includes("Whole Workspace"))
    assert.ok(wholeBtn, "Create DB drawer renders Whole Workspace chip")
    assert.equal(wholeBtn.getAttribute("aria-pressed"), "false")
    wholeBtn.click()
    await window.happyDOM.waitUntilComplete()
    assert.equal(
      wholeBtn.getAttribute("aria-pressed"),
      "true",
      "Whole Workspace toggle sets aria-pressed=true (not inverted)",
    )

    const submitCreate = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-testid="globe"] button')).find(
      (btn) => btn.textContent?.trim() === "Create Database",
    )
    assert.ok(submitCreate, "Create DB drawer renders Create Database submit button")
    submitCreate.click()
    await window.happyDOM.waitUntilComplete()

    // Simulate backend error with empty databases array — drawer MUST stay open and existing DB card MUST NOT be wiped!
    post({
      type: "vectorDatabasesLoaded",
      workspacePath: "/workspace",
      lancedbDirectory: "/tmp/lancedb",
      totalDiskBytes: 0,
      databases: [],
      error: "Server is not connected yet.",
    })
    await window.happyDOM.waitUntilComplete()
    assert.ok(
      root.querySelector('[data-testid="globe"] .globe-panel'),
      "Create DB drawer remains open after submission error",
    )
    assert.equal(
      root.querySelectorAll('[data-testid="globe"] .globe-card').length,
      1,
      "Transient error with empty databases payload preserves previously loaded DB list",
    )
    assert.ok(
      root.querySelector('[data-testid="globe"] [role="alert"]')?.textContent?.includes("Server is not connected yet."),
      "GlobeView displays role=alert error banner",
    )
  } finally {
    dispose()
    root.remove()
  }
}

// ---------------------------------------------------------------------------
// Scenario 5: Solid store reactivity for per-tab override getters. A memo must
//             observe a newly added key on the first produce() mutation without
//             any other invalidation, and explicit null must override inherited state.
// ---------------------------------------------------------------------------
{
  createRoot((dispose) => {
    const sessions = {
      ses_react: { id: "ses_react", indexing: { enabled: true }, tabSettings: { config: { model: "base/model" } } },
    } as unknown as Record<string, any>

    // Indexing overrides
    {
      const [selections, setSelections] = createStore<Record<string, any>>({})
      const value = createMemo(() => getSessionIndexing(selections, sessions, "ses_react"))
      const request = createMemo(() => getSessionIndexingRequest(selections, "ses_react"))
      assert.equal(value()?.enabled, true, "indexing memo reads inherited session state before any override")
      assert.equal(request(), undefined, "indexing request is undefined while key is absent")
      setSelections(
        produce((state) => {
          state.ses_react = { enabled: false }
        }),
      )
      assert.equal(value()?.enabled, false, "indexing memo updates immediately when first key is added via produce")
      assert.equal(request()?.enabled, false, "indexing request reflects newly added override")
      setSelections(
        produce((state) => {
          state.ses_react = null
        }),
      )
      assert.equal(value(), null, "explicit null indexing override returns null, not inherited state")
      assert.equal(request(), null, "explicit null indexing request returns null")
    }

    // Tab settings overrides
    {
      const [selections, setSelections] = createStore<Record<string, any>>({})
      const value = createMemo(() => getTabSettings(selections, sessions, "ses_react"))
      const request = createMemo(() => getTabSettingsRequest(selections, "ses_react"))
      assert.equal(value()?.config?.model, "base/model", "tab settings memo reads inherited state before any override")
      assert.equal(request(), undefined, "tab settings request is undefined while key is absent")
      setSelections(
        produce((state) => {
          state.ses_react = { config: { model: "tab/model" } }
        }),
      )
      assert.equal(
        value()?.config?.model,
        "tab/model",
        "tab settings memo updates immediately when first key is added via produce",
      )
      assert.equal(request()?.config?.model, "tab/model", "tab settings request reflects newly added override")
      setSelections(
        produce((state) => {
          state.ses_react = null
        }),
      )
      assert.equal(value(), null, "explicit null tab settings override returns null, not inherited state")
      assert.equal(request(), null, "explicit null tab settings request returns null")
    }

    // Subagent model overrides
    {
      const [selections, setSelections] = createStore<Record<string, any>>({})
      const value = createMemo(() => getSubagentModel(selections, sessions, "ses_react"))
      const request = createMemo(() => getSubagentRequest(selections, "ses_react"))
      assert.equal(value(), null, "subagent memo reads inherited null before any override")
      assert.equal(request(), undefined, "subagent request is undefined while key is absent")
      setSelections(
        produce((state) => {
          state.ses_react = { providerID: "openai", modelID: "gpt" }
        }),
      )
      assert.equal(value()?.modelID, "gpt", "subagent memo updates immediately when first key is added via produce")
      assert.equal(request()?.modelID, "gpt", "subagent request reflects newly added override")
      setSelections(
        produce((state) => {
          state.ses_react = null
        }),
      )
      assert.equal(value(), null, "explicit null subagent override returns null")
      assert.equal(request(), null, "explicit null subagent request returns null")
    }

    dispose()
  })
}

assert.deepEqual(errors, [])
await window.happyDOM.close()
