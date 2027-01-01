import assert from "node:assert/strict"
import { Window } from "happy-dom"
import type { VectorDatabaseEntry, WebviewMessage } from "../../webview-ui/src/types/messages"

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

const sent: WebviewMessage[] = []
Object.defineProperty(globalThis, "acquireVsCodeApi", {
  value: () => ({
    postMessage: (message: WebviewMessage) => sent.push(message),
    getState: () => undefined,
    setState: () => {},
  }),
})

const { createSignal } = await import("solid-js")
const { render } = await import("solid-js/web")
const { post } = await import("../../webview-ui/src/utils/webview-message")
const { VSCodeProvider } = await import("../../webview-ui/src/context/vscode")
const { ConfigContext } = await import("../../webview-ui/src/context/config")
const { ServerContext } = await import("../../webview-ui/src/context/server")
const { SessionContext } = await import("../../webview-ui/src/context/session")
const { IndexingProvider } = await import("../../webview-ui/src/context/indexing")
const GlobeView = (await import("../../webview-ui/src/components/globe/GlobeView")).default

const partialMessage = "Partial index (1,234 chunks, resumable)"
const row = (extra: Record<string, unknown>): VectorDatabaseEntry => ({
  id: "db-partial",
  name: "partial-project",
  kind: "unit",
  workspacePath: "/repo",
  includePaths: ["pkg-a"],
  provider: "openai-compatible",
  modelId: "qwen-embed",
  dimension: 1024,
  diskBytes: 4096,
  chunkCount: 1234,
  fileCount: 120,
  complete: false,
  modifiedAt: 1,
  running: false,
  status: { state: "Standby", message: partialMessage, processedFiles: 40, totalFiles: 120, percent: 0 },
  ...extra,
})

const initialRows = [
  row({}),
  row({
    id: "db-complete",
    name: "complete-project",
    complete: true,
    chunkCount: 500,
    running: false,
    status: { state: "Complete", message: "Indexed (500 chunks)", processedFiles: 120, totalFiles: 120, percent: 100 },
  }),
  row({
    id: "db-standby",
    name: "standby-project",
    complete: true,
    chunkCount: 200,
    running: true,
    status: {
      state: "Standby",
      message: "Watcher active; indexing on demand",
      processedFiles: 10,
      totalFiles: 120,
      percent: 0,
    },
  }),
  row({
    id: "db-live",
    name: "active-project",
    chunkCount: 50,
    running: true,
    status: { state: "In Progress", message: "Indexing files", processedFiles: 1, totalFiles: 4, percent: 25 },
  }),
]

const [config] = createSignal({})
const [connected] = createSignal(true)
const [currentSessionID] = createSignal<string | undefined>("ses_1")
const root = document.createElement("div")
document.body.appendChild(root)

const cardsByName = () => {
  const map = new Map<string, Element>()
  for (const card of root.querySelectorAll(".globe-card")) {
    const name = card.querySelector(".globe-card-name")?.textContent ?? ""
    map.set(name, card)
  }
  return map
}

const btnByText = (card: Element | undefined, text: string) => {
  assert.ok(card, `missing card for button ${text}`)
  const btn = [...card.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)
  assert.ok(btn, `missing button ${text}`)
  return btn as HTMLButtonElement
}

try {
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
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 16384,
    databases: initialRows,
  })
  await Promise.resolve()

  const initial = cardsByName()
  assert.equal(initial.size, 4)

  const partialBadge = initial.get("partial-project")?.querySelector(".indexing-status-badge")
  assert.equal(partialBadge?.textContent, "IDX Partial")
  assert.ok(partialBadge?.classList.contains("indexing-status-badge--warning"))
  assert.ok(!partialBadge?.classList.contains("indexing-status-badge--muted"))
  assert.equal(partialBadge?.getAttribute("title"), partialMessage)
  assert.equal(initial.get("partial-project")?.querySelector(".globe-status-detail")?.textContent, partialMessage)

  const completeBadge = initial.get("complete-project")?.querySelector(".indexing-status-badge")
  assert.equal(completeBadge?.textContent, "IDX Complete")
  assert.ok(completeBadge?.classList.contains("indexing-status-badge--success"))
  assert.ok(!completeBadge?.classList.contains("indexing-status-badge--warning"))
  assert.equal(initial.get("complete-project")?.querySelector(".globe-status-detail"), null)

  const standbyBadge = initial.get("standby-project")?.querySelector(".indexing-status-badge")
  assert.equal(standbyBadge?.textContent, "IDX Standby")
  assert.ok(standbyBadge?.classList.contains("indexing-status-badge--muted"))
  assert.ok(!standbyBadge?.classList.contains("indexing-status-badge--warning"))
  assert.equal(initial.get("standby-project")?.querySelector(".globe-status-detail"), null)

  const liveBadge = initial.get("active-project")?.querySelector(".indexing-status-badge")
  assert.equal(liveBadge?.textContent, "IDX 25% 1/4")
  assert.ok(liveBadge?.classList.contains("indexing-status-badge--warning"))
  assert.equal(initial.get("active-project")?.querySelector(".globe-status-detail")?.textContent, "Indexing files")
  assert.ok(btnByText(initial.get("active-project"), "Pause"))
  assert.equal(
    [...initial.get("complete-project")!.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Pause"),
    false,
  )
  assert.equal(
    initial.get("active-project")?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
    "25",
  )

  // A cached replay must not clear busy state, and fresh non-cached data stays authoritative.
  btnByText(initial.get("partial-project"), "Compact").click()
  await Promise.resolve()
  assert.equal(btnByText(cardsByName().get("partial-project"), "Compact").disabled, true)

  post({
    type: "vectorDatabasesLoaded",
    cached: true,
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 16384,
    databases: initialRows,
  })
  await Promise.resolve()
  assert.equal(btnByText(cardsByName().get("partial-project"), "Compact").disabled, true)
  assert.equal(
    cardsByName().get("partial-project")?.querySelector(".indexing-status-badge")?.textContent,
    "IDX Partial",
  )

  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 16384,
    message: "Compact queued",
    databases: [
      row({
        complete: true,
        status: {
          state: "Complete",
          message: "Indexed (1,234 chunks)",
          processedFiles: 120,
          totalFiles: 120,
          percent: 100,
        },
      }),
    ],
  })
  await Promise.resolve()
  assert.equal(btnByText(cardsByName().get("partial-project"), "Compact").disabled, false)
  assert.equal(
    cardsByName().get("partial-project")?.querySelector(".indexing-status-badge")?.textContent,
    "IDX Complete",
  )
  assert.equal(cardsByName().get("partial-project")?.querySelector(".globe-status-detail"), null)

  dispose()
  root.remove()

  // Cached preview with non-empty rows must still trigger a fetch on disconnected -> connected transition.
  sent.length = 0
  const [reconnected, setReconnected] = createSignal(true)
  const root2 = document.createElement("div")
  document.body.appendChild(root2)
  const reqCount = () => sent.filter((m) => m.type === "requestVectorDatabases").length

  const dispose2 = render(
    () => (
      <VSCodeProvider>
        <ConfigContext.Provider value={{ config, features: () => ({ indexing: true }) } as never}>
          <ServerContext.Provider value={{ isConnected: reconnected } as never}>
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
    root2,
  )

  await Promise.resolve()
  assert.equal(reqCount(), 1, "mount requests vector databases once")

  setReconnected(false)
  await Promise.resolve()
  assert.equal(reqCount(), 1, "disconnect transition itself does not fetch")

  post({
    type: "vectorDatabasesLoaded",
    cached: true,
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 16384,
    databases: initialRows,
  })
  await Promise.resolve()
  assert.ok(root2.querySelectorAll(".globe-card").length > 0, "cached rows must render before reconnect")

  setReconnected(true)
  await Promise.resolve()
  assert.equal(reqCount(), 2, "reconnect with cached-only rows and no fresh data must refetch")

  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 16384,
    databases: initialRows,
  })
  await Promise.resolve()
  setReconnected(false)
  await Promise.resolve()
  setReconnected(true)
  await Promise.resolve()
  assert.equal(reqCount(), 2, "reconnect with non-empty fresh rows does not need extra fetch")

  dispose2()
  root2.remove()
} finally {
  globalThis.setInterval = origSetInterval
  globalThis.clearInterval = origClearInterval
  globalThis.setTimeout = origSetTimeout
  globalThis.clearTimeout = origClearTimeout
  await win.happyDOM.close()
}
