import assert from "node:assert/strict"
import { Window } from "happy-dom"
import type { WebviewMessage } from "../../webview-ui/src/types/messages"

const win = new Window({ url: "https://kilo.test" })
Object.defineProperty(win, "origin", { value: win.location.origin })
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  MessageEvent: win.MessageEvent,
  MutationObserver: win.MutationObserver,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  getComputedStyle: win.getComputedStyle.bind(win),
})

const origSetInterval = globalThis.setInterval
const origClearInterval = globalThis.clearInterval
const origSetTimeout = globalThis.setTimeout
const origClearTimeout = globalThis.clearTimeout

const intervals = new Map<number, () => void>()
const timeouts = new Map<number, () => void>()
let nextTimerId = 1
const installFakeTimers = () => {
  intervals.clear()
  timeouts.clear()
  globalThis.setInterval = ((fn: () => void) => {
    const id = nextTimerId++
    intervals.set(id, fn)
    return id as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    intervals.delete(id as unknown as number)
  }) as typeof clearInterval
  globalThis.setTimeout = ((fn: () => void) => {
    const id = nextTimerId++
    timeouts.set(id, fn)
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timeouts.delete(id as unknown as number)
  }) as typeof clearTimeout
}
const restoreTimers = () => {
  globalThis.setInterval = origSetInterval
  globalThis.clearInterval = origClearInterval
  globalThis.setTimeout = origSetTimeout
  globalThis.clearTimeout = origClearTimeout
}
installFakeTimers()

let isHidden = false
Object.defineProperty(document, "hidden", { configurable: true, get: () => isHidden })

const sent: WebviewMessage[] = []
Object.defineProperty(globalThis, "acquireVsCodeApi", {
  value: () => ({
    postMessage: (message: WebviewMessage) => sent.push(message),
    getState: () => undefined,
    setState: () => {},
  }),
})

const { createEffect, createRoot, createSignal } = await import("solid-js")
const { render } = await import("solid-js/web")
const { post } = await import("../../webview-ui/src/utils/webview-message")
const { VSCodeProvider } = await import("../../webview-ui/src/context/vscode")
const { ConfigContext } = await import("../../webview-ui/src/context/config")
const { ServerContext } = await import("../../webview-ui/src/context/server")
const { SessionContext } = await import("../../webview-ui/src/context/session")
const { LanguageContext } = await import("../../webview-ui/src/context/language")
const { IndexingProvider } = await import("../../webview-ui/src/context/indexing")
const { NotificationsProvider } = await import("../../webview-ui/src/context/notifications")
const { ImageModelsProvider } = await import("../../webview-ui/src/context/image-models")
const { SpeechToTextModelsProvider } = await import("../../webview-ui/src/context/speech-to-text-models")
const { pollBackgroundJobs } = await import("../../webview-ui/src/components/chat/background-jobs")
const { emptyPageState, errorPagePatch } = await import("../../webview-ui/src/context/session-utils")
const GlobeView = (await import("../../webview-ui/src/components/globe/GlobeView")).default
const CloudSessionList = (await import("../../webview-ui/src/components/history/CloudSessionList")).default

const count = (type: string) => sent.filter((m) => m.type === type).length

try {
  // 1. NotificationsProvider: 0-notification reply stops retry interval
  {
    sent.length = 0
    intervals.clear()
    const root = document.createElement("div")
    const dispose = render(
      () => (
        <VSCodeProvider>
          <NotificationsProvider>{null}</NotificationsProvider>
        </VSCodeProvider>
      ),
      root,
    )
    assert.equal(count("requestNotifications"), 1)
    post({ type: "notificationsLoaded", notifications: [], dismissedIds: [] })
    const [tick] = [...intervals.values()]
    assert.ok(tick, "expected retry interval registered")
    tick()
    assert.equal(count("requestNotifications"), 1, "must not retry after empty notificationsLoaded")
    assert.equal(intervals.size, 0, "must clear retry interval once loaded")
    dispose()
  }

  // 2. ImageModelsProvider & SpeechToTextModelsProvider cancel 3s retry timers on first reply
  {
    sent.length = 0
    timeouts.clear()
    const [config] = createSignal({})
    const root = document.createElement("div")
    const dispose = render(
      () => (
        <VSCodeProvider>
          <ConfigContext.Provider value={{ config, features: () => ({ indexing: true }) } as never}>
            <ImageModelsProvider>
              <SpeechToTextModelsProvider>{null}</SpeechToTextModelsProvider>
            </ImageModelsProvider>
          </ConfigContext.Provider>
        </VSCodeProvider>
      ),
      root,
    )
    assert.equal(count("requestImageModels"), 1)
    assert.equal(count("requestSpeechToTextModels"), 1)
    assert.ok(timeouts.size >= 2)
    post({ type: "imageModelsLoaded", models: [] })
    post({ type: "speechToTextModelsLoaded", seq: 1, models: [], configured: false, available: false })
    for (const fn of [...timeouts.values()]) fn()
    assert.equal(count("requestImageModels"), 1)
    assert.equal(count("requestSpeechToTextModels"), 1)
    dispose()
  }

  // 3. pollBackgroundJobs pauses when hidden or idle and resumes when visible or busy
  {
    sent.length = 0
    intervals.clear()
    isHidden = false
    const [currentSessionID] = createSignal<string | undefined>("ses_1")
    const [allStatusMap, setAllStatusMap] = createSignal<Record<string, { type: string }>>({
      ses_1: { type: "idle" },
    })
    const Harness = () => {
      pollBackgroundJobs()
      return null
    }
    const root = document.createElement("div")
    const dispose = render(
      () => (
        <VSCodeProvider>
          <SessionContext.Provider value={{ currentSessionID, allStatusMap } as never}>
            <Harness />
          </SessionContext.Provider>
        </VSCodeProvider>
      ),
      root,
    )
    const bgSent = () =>
      sent.filter((m): m is Extract<WebviewMessage, { type: "requestBackgroundJobs" }> => m.type === "requestBackgroundJobs")
    assert.equal(bgSent().length, 1)
    post({ type: "backgroundJobsLoaded", sessionID: "ses_1", requestID: bgSent()[0]!.requestID, jobs: [] })

    const runTicks = () => [...intervals.values()].forEach((fn) => fn())
    runTicks()
    runTicks()
    assert.equal(bgSent().length, 1, "must not poll while idle with no running jobs")

    setAllStatusMap({ ses_1: { type: "busy" } })
    isHidden = true
    runTicks()
    assert.equal(bgSent().length, 1, "must not poll while document.hidden is true")

    isHidden = false
    document.dispatchEvent(new Event("visibilitychange"))
    assert.equal(bgSent().length, 2, "must poll immediately on visibility resume")
    post({
      type: "backgroundJobsLoaded",
      sessionID: "ses_1",
      requestID: bgSent()[1]!.requestID,
      jobs: [{ id: "j1", status: "running" }],
    })

    setAllStatusMap({ ses_1: { type: "idle" } })
    runTicks()
    assert.equal(bgSent().length, 3, "must keep polling while an active running job exists")
    dispose()
  }

  // 4. errorPagePatch marks olderError and breaks transcript-search auto-paging retry loops
  {
    const whileOlder = errorPagePatch({ ...emptyPageState, loadingOlder: true, hasMore: true })
    assert.equal(whileOlder.olderError, true)
    assert.equal(whileOlder.loadingOlder, false)
    const whileInit = errorPagePatch({ ...emptyPageState, loadingInitial: true, hasMore: true })
    assert.equal(whileInit.olderError, undefined)

    let loads = 0
    const dispose = createRoot((d) => {
      const [loadingOlder, setLoadingOlder] = createSignal(false)
      const [olderError, setOlderError] = createSignal(false)
      const [hasOlder] = createSignal(true)
      const loadOlderMessages = () => {
        loads++
        setLoadingOlder(true)
        setLoadingOlder(false)
        setOlderError(true)
      }
      createEffect(() => {
        const searching = hasOlder() && !olderError()
        if (!searching || loadingOlder()) return
        loadOlderMessages()
      })
      return d
    })
    await Promise.resolve()
    assert.equal(loads, 1, "must halt auto-paging after first failure")
    dispose()
  }

  // 5. GlobeView: no duplicate mount fetch when connected with 0 DBs, recovers on reconnect, pauses poll when hidden
  {
    sent.length = 0
    intervals.clear()
    isHidden = false
    const [config] = createSignal({})
    const [connected, setConnected] = createSignal(true)
    const [currentSessionID] = createSignal<string | undefined>("ses_1")
    const root = document.createElement("div")
    const dispose = render(
      () => (
        <VSCodeProvider>
          <ConfigContext.Provider value={{ config, features: () => ({ indexing: true }) } as never}>
            <ServerContext.Provider value={{ isConnected: connected } as never}>
              <SessionContext.Provider
                value={
                  {
                    currentSessionID,
                    draftSessionID: () => undefined,
                    sessionIndexing: () => null,
                    sessions: () => [],
                    setSessionIndexing: () => {},
                  } as never
                }
              >
                <IndexingProvider>
                  <GlobeView />
                </IndexingProvider>
              </SessionContext.Provider>
            </ServerContext.Provider>
          </ConfigContext.Provider>
        </VSCodeProvider>
      ),
      root,
    )
    await Promise.resolve()
    assert.equal(count("requestVectorDatabases"), 1, "must not fire duplicate requestVectorDatabases on mount")

    // Transition disconnected -> connected with 0 DBs triggers recovery fetch
    setConnected(false)
    await Promise.resolve()
    setConnected(true)
    await Promise.resolve()
    assert.equal(count("requestVectorDatabases"), 2, "must re-fetch on disconnected->connected transition when empty")

    // Active In Progress DB starts polling; hidden tab pauses polling; visible resumes
    post({
      type: "vectorDatabasesLoaded",
      workspacePath: "/repo",
      lancedbDirectory: "/db",
      totalDiskBytes: 100,
      databases: [
        {
          id: "db1",
          name: "Repo",
          kind: "unit",
          workspacePath: "/repo",
          includePaths: [],
          isWholeWorkspace: true,
          provider: "openai",
          modelId: "text-embedding-3-small",
          dimension: 1536,
          complete: false,
          chunkCount: 1,
          fileCount: 1,
          diskBytes: 100,
          updatedAt: Date.now(),
          watcherMode: "live",
          inWorkspace: true,
          running: true,
          status: { state: "In Progress", message: "Scanning", processedFiles: 1, totalFiles: 10, percent: 10 },
        },
      ],
    })
    await Promise.resolve()
    const beforePoll = count("requestVectorDatabases")
    isHidden = true
    ;[...intervals.values()].forEach((fn) => fn())
    assert.equal(count("requestVectorDatabases"), beforePoll, "GlobeView must pause polling while document.hidden")
    isHidden = false
    ;[...intervals.values()].forEach((fn) => fn())
    assert.equal(count("requestVectorDatabases"), beforePoll + 1, "GlobeView must poll while visible and In Progress")
    dispose()
  }

  // 6. CloudSessionList surfaces error + Retry on initial failure and preserves pages on loadMore failure
  {
    sent.length = 0
    const root = document.createElement("div")
    document.body.append(root)
    const dispose = render(
      () => (
        <VSCodeProvider>
          <LanguageContext.Provider value={{ t: (key: string) => key } as never}>
            <CloudSessionList onSelectSession={() => {}} />
          </LanguageContext.Provider>
        </VSCodeProvider>
      ),
      root,
    )
    post({ type: "gitRemoteUrlLoaded", gitUrl: "https://github.com/org/repo" })
    await Promise.resolve()
    assert.equal(count("requestCloudSessions"), 1)

    // First page succeeds with a nextCursor
    post({
      type: "cloudSessionsLoaded",
      sessions: [
        {
          session_id: "c1",
          title: "Cloud 1",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
      nextCursor: "cur_2",
    })
    await Promise.resolve()

    // Click Load more, then fail with error -> error text + Retry button appear and clicking Retry retries loadMore with cursor
    const loadMoreBtn = root.querySelector("button.cloud-session-load-more-btn") as HTMLButtonElement | null
    assert.ok(loadMoreBtn, "expected Load more button")
    loadMoreBtn.click()
    await Promise.resolve()
    assert.equal(count("requestCloudSessions"), 2)
    post({ type: "cloudSessionsLoaded", sessions: [], nextCursor: null, error: "Gateway timeout" })
    await Promise.resolve()

    const alert = root.querySelector('[role="alert"]')
    assert.ok(alert, "expected role=alert on cloud session loadMore error")
    assert.ok(alert.textContent?.includes("Gateway timeout"), "expected error text visible alongside Retry")
    const retryBtn = alert.querySelector("button") as HTMLButtonElement | null
    assert.ok(retryBtn)
    retryBtn.click()
    await Promise.resolve()
    const cloudReqs = sent.filter(
      (m): m is Extract<WebviewMessage, { type: "requestCloudSessions" }> => m.type === "requestCloudSessions",
    )
    assert.equal(cloudReqs.length, 3)
    assert.equal(cloudReqs[2]?.cursor, "cur_2", "Retry after loadMore failure should retry the cursor instead of wiping")
    dispose()
    root.remove()
  }
} finally {
  restoreTimers()
  await win.happyDOM.close()
}
