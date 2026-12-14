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
Object.defineProperty(globalThis, "acquireVsCodeApi", {
  value: () => ({
    postMessage: () => {},
    getState: () => savedState,
    setState: (next: Record<string, unknown>) => {
      savedState = next
    },
  }),
})

const { render } = await import("solid-js/web")
const { Show, createSignal } = await import("solid-js")
const { VSCodeProvider } = await import("../../webview-ui/src/context/vscode")
const { LanguageProvider } = await import("../../webview-ui/src/context/language")
const { ServerContext } = await import("../../webview-ui/src/context/server")
const { ConfigContext, useConfig } = await import("../../webview-ui/src/context/config")
const { DisplayContext, useDisplay } = await import("../../webview-ui/src/context/display")
const { SessionContext } = await import("../../webview-ui/src/context/session")
const { LocalTabsProvider } = await import("../../webview-ui/src/context/local-tabs")
const { TabConfigProvider, useTabConfig } = await import("../../webview-ui/src/context/tab-config")
const { SessionTabStrip } = await import("../../webview-ui/src/components/chat/SessionTabStrip")
const { COMPOSER } = await import("../../webview-ui/src/context/session-model-store")
const { post } = await import("../../webview-ui/src/utils/webview-message")

function makeOuterMocks(opts: {
  initialSessions: Array<{ id: string; title?: string }>
  initialCurrent?: string
}) {
  const [currentSessionID, setCurrentSessionID] = createSignal<string | undefined>(opts.initialCurrent)
  const [draftSessionID, setDraftSessionID] = createSignal<string | undefined>(undefined)
  const [sessions] = createSignal(opts.initialSessions)
  const [tabSettingsMap, setTabSettingsMap] = createSignal<Record<string, any>>({})
  const [indexingMap] = createSignal<Record<string, any>>({})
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
    selectModel: () => {},
    selectSubagentModel: () => {},
  }

  const serverValue: any = {
    isConnected: () => true,
  }

  return {
    configValue,
    displayValue,
    sessionValue,
    serverValue,
    setCurrentSessionID,
    setDraftSessionID,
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

assert.deepEqual(errors, [])
await window.happyDOM.close()
