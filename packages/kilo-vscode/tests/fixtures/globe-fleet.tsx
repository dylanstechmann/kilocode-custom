import assert from "node:assert/strict"
import { Window } from "happy-dom"
import type {
  FleetJobSnapshot,
  MaintenanceQueueSnapshot,
  VectorDatabaseEntry,
  WebviewMessage,
} from "../../webview-ui/src/types/messages"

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
  InputEvent: win.InputEvent,
  KeyboardEvent: win.KeyboardEvent,
  MessageEvent: win.MessageEvent,
  MutationObserver: win.MutationObserver,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  getComputedStyle: win.getComputedStyle.bind(win),
})

const intervals = new Map<number, () => void>()
let nextTimerId = 1
globalThis.setInterval = ((fn: () => void) => {
  const id = nextTimerId++
  intervals.set(id, fn)
  return id
}) as unknown as typeof setInterval
globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
  intervals.delete(id as unknown as number)
}) as typeof clearInterval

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

const GiB = 1024 ** 3
const MiB = 1024 ** 2

const db = (extra: Partial<VectorDatabaseEntry>): VectorDatabaseEntry => ({
  id: "d",
  name: "d",
  kind: "unit",
  workspacePath: "/repo/pkg",
  includePaths: ["pkg"],
  provider: "openrouter",
  modelId: "qwen/qwen3-embedding-8b",
  dimension: 4096,
  diskBytes: 100 * MiB,
  chunkCount: 100,
  fileCount: 10,
  complete: true,
  running: false,
  status: { state: "Complete", message: "Indexed (100 chunks)", processedFiles: 10, totalFiles: 10, percent: 100 },
  ...extra,
})

const rows: VectorDatabaseEntry[] = [
  db({
    id: "root-db",
    name: "root-fallback-db",
    isWholeWorkspace: true,
    includePaths: [],
    workspacePath: "/repo",
    reclaimableBytes: 2.5 * GiB,
    lastCompactedAt: 1_700_000_000_000,
    diskBytes: 2 * GiB,
    chunkCount: 5000,
  }),
  db({
    id: "folder-live",
    name: "live-partial-folder",
    isWholeWorkspace: false,
    includePaths: ["packages/opencode"],
    workspacePath: "/repo/packages/opencode",
    dbPath: "/data/opencode.lance",
    complete: false,
    running: true,
    workerLoaded: true,
    chunkCount: 50,
    status: { state: "In Progress", message: "Indexing files", processedFiles: 1, totalFiles: 4, percent: 25 },
  }),
  db({
    id: "folder-partial",
    name: "idle-partial-folder",
    isWholeWorkspace: false,
    includePaths: ["packages/partial"],
    workspacePath: "/repo/packages/partial",
    complete: false,
    chunkCount: 100,
    partialReason: "Paused by user after timeout",
    status: {
      state: "Standby",
      message: "Partial index (100 chunks, resumable)",
      processedFiles: 10,
      totalFiles: 100,
      percent: 0,
    },
  }),
  db({
    id: "ext-db",
    name: "external-db",
    isWholeWorkspace: false,
    inWorkspace: false,
    includePaths: [],
    workspacePath: "/other/workspace/external-long-folder-segment-name-that-wraps",
    diskBytes: 200 * MiB,
  }),
  db({
    id: "col-virt-1",
    name: "virtual-collection-db",
    kind: "virtual",
    isWholeWorkspace: false,
    includePaths: ["packages/virt"],
    workspacePath: "/repo",
  }),
  db({
    id: "phys-1",
    name: "physical-snapshot-db",
    kind: "physical",
    isWholeWorkspace: false,
    includePaths: ["packages/a"],
    workspacePath: "/repo/.kilo/snapshots/phys-1",
  }),
  db({
    id: "zero-db",
    name: "zero-chunk-complete",
    isWholeWorkspace: false,
    includePaths: ["packages/empty"],
    workspacePath: "/repo/packages/empty",
    complete: true,
    chunkCount: 0,
    status: { state: "Complete", message: "Indexed (0 chunks)", processedFiles: 0, totalFiles: 0, percent: 100 },
  }),
  db({
    id: "unit-pkg-a",
    name: "pkg-a-folder-db",
    isWholeWorkspace: false,
    includePaths: ["pkg/a"],
    workspacePath: "/repo/pkg/a",
  }),
  db({
    id: "col-virt-whole",
    name: "whole-workspace-virtual",
    kind: "virtual",
    isWholeWorkspace: true,
    includePaths: [],
    workspacePath: "/repo",
    diskBytes: 300 * MiB,
    chunkCount: 900,
  }),
  db({
    id: "col-virt-sources",
    name: "source-ids-virtual-in-progress",
    kind: "virtual",
    isWholeWorkspace: false,
    includePaths: [],
    workspacePath: "/repo",
    diskBytes: 200 * MiB,
    chunkCount: 500,
    running: true,
    status: { state: "In Progress", message: "Indexing members", processedFiles: 2, totalFiles: 8, percent: 25 },
  }),
  db({
    id: "col-virt-multi",
    name: "scoped-virtual-ab",
    kind: "virtual",
    isWholeWorkspace: false,
    includePaths: ["pkg/a", "pkg/b"],
    workspacePath: "/repo",
    diskBytes: 150 * MiB,
    chunkCount: 300,
  }),
]

const runningJob: FleetJobSnapshot = {
  id: "fleet-job-1",
  workspaceRoot: "/repo",
  profile: { provider: "openrouter", modelId: "qwen/qwen3-embedding-8b", dimension: 4096 },
  action: "index",
  trigger: "manual",
  state: "running",
  startedAt: 1_000,
  updatedAt: 5_000,
  totalFolders: 5,
  completedFolders: 2,
  queuedPriority: 2,
  queuedBackground: 3,
  activeFolderCount: 1,
  currentFolder: "packages/opencode",
  active: [
    { relPath: "packages/opencode", phase: "scan", processedFiles: 1, totalFiles: 4 },
    { relPath: "", phase: "scan", processedFiles: 10, totalFiles: 20 },
  ],
  priorityPaths: ["packages/opencode"],
  reclaimedBytes: GiB,
  removedFiles: 4,
  removedChunks: 12,
  failed: 5,
  errors: Array.from({ length: 7 }, (_, i) => ({ relPath: `pkg-${i}`, message: `failed embed batch ${i}` })),
  includeRootFallback: true,
  rootFallbackState: "running",
}

const finishedJob: FleetJobSnapshot = {
  ...runningJob,
  id: "finished-job-1",
  action: "clean",
  state: "completed_with_errors",
  totalFolders: 4,
  completedFolders: 4,
  activeFolderCount: 0,
  active: [],
  failed: 1,
  errors: [{ relPath: "pkg-a", message: "pruned with warning" }],
  completedAt: 126_000,
  includeRootFallback: false,
  rootFallbackState: undefined,
}

const maintenance: MaintenanceQueueSnapshot = {
  running: 1,
  queued: 2,
  items: [
    { dbPath: "/data/opencode.lance", kind: "compact", state: "running", unitDir: "/repo/packages/opencode" },
    { dbPath: "/data/other.lance", kind: "prune", state: "queued", unitDir: "/repo/packages/partial" },
  ],
}

function load(fleet: FleetJobSnapshot[] = [runningJob, finishedJob]) {
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    workspaceDiskBytes: 2 * GiB,
    snapshotDiskBytes: 512 * MiB,
    externalDiskBytes: 200 * MiB,
    reclaimableBytes: 2.5 * GiB,
    databases: rows,
    fleet,
    activeMaintenanceCount: 3,
    maintenance,
  })
}

const tabOverrides: Array<{ override: Record<string, unknown> | null | undefined; scopeId: string }> = []
const [connected] = createSignal(true)
const [tabPaths, setTabPaths] = createSignal(["packages/opencode"])
const [tabProfile, setTabProfile] = createSignal<Record<string, unknown>>({})
const root = document.createElement("div")
document.body.appendChild(root)

const cardByName = (name: string) => {
  for (const card of root.querySelectorAll(".globe-card")) {
    if (card.querySelector(".globe-card-name")?.textContent?.trim() === name) return card
  }
  throw new Error(`missing card ${name}`)
}

const btn = (scope: ParentNode, text: string): HTMLButtonElement => {
  const found = [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)
  assert.ok(found, `missing button ${text}`)
  return found as HTMLButtonElement
}

const hasBtn = (scope: ParentNode, text: string): boolean =>
  [...scope.querySelectorAll("button")].some((b) => b.textContent?.trim() === text)

const fleetMessages = () =>
  sent.filter((m) => m.type === "vectorDatabaseFleet") as Array<
    Extract<WebviewMessage, { type: "vectorDatabaseFleet" }>
  >
const reqCount = () => sent.filter((m) => m.type === "requestVectorDatabases").length

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new window.InputEvent("input", { bubbles: true }))
}

try {
  const mutationCount = () =>
    sent.filter((m) => m.type === "vectorDatabaseAction" || m.type === "vectorDatabaseFleet").length
  const postMutationDone = (message: string, databases: VectorDatabaseEntry[] = rows) => {
    post({
      type: "vectorDatabasesLoaded",
      workspacePath: "/repo",
      lancedbDirectory: "/tmp/lance",
      totalDiskBytes: 3 * GiB,
      databases,
      fleet: [runningJob, finishedJob],
      activeMaintenanceCount: 3,
      maintenance,
      message,
    })
  }

  const dispose = render(
    () => (
      <VSCodeProvider>
        <ConfigContext.Provider value={{ config: () => ({}), features: () => ({ indexing: true }) } as never}>
          <ServerContext.Provider value={{ isConnected: connected } as never}>
            <SessionContext.Provider
              value={
                {
                  currentSessionID: () => "ses_1",
                  draftSessionID: () => undefined,
                  sessionIndexing: () => ({ enabled: true, includePaths: tabPaths(), ...tabProfile() }),
                  sessions: () => [{ id: "ses_1", title: "Main tab" }],
                  setSessionIndexing: (override: Record<string, unknown> | null | undefined, scopeId: string) =>
                    tabOverrides.push({ override, scopeId }),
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
  load()
  await Promise.resolve()

  // Fleet bar loading state: folder catalog not loaded yet disables Index Missing & Partial.
  const loadingBar = root.querySelector(".globe-fleet-bar") as HTMLElement
  assert.ok(loadingBar)
  const loadingMissing = btn(loadingBar, "Index Missing & Partial")
  assert.equal(loadingMissing.disabled, true, "missing action disabled while workspace folders load")
  loadingMissing.disabled = false
  loadingMissing.click()
  loadingMissing.disabled = true
  await Promise.resolve()
  assert.ok(
    root.querySelector(".globe-banner")?.textContent?.includes("Loading workspace folders"),
    "loading notice shown instead of completion claim",
  )

  post({
    type: "workspaceSubfoldersLoaded",
    root: "/repo",
    folders: ["packages/opencode", "packages/partial", "packages/unindexed", "packages/empty"],
  })
  await Promise.resolve()

  // Kind labels, badges, scope labels, provider label, reclaimable pill.
  assert.equal(cardByName("root-fallback-db").querySelector(".globe-badge")?.textContent, "Workspace Root DB")
  assert.equal(cardByName("live-partial-folder").querySelector(".globe-badge")?.textContent, "Folder DB")
  assert.equal(cardByName("virtual-collection-db").querySelector(".globe-badge")?.textContent, "Virtual Collection")
  assert.equal(cardByName("physical-snapshot-db").querySelector(".globe-badge")?.textContent, "Physical Snapshot")
  assert.equal(cardByName("zero-chunk-complete").querySelector(".indexing-status-badge")?.textContent, "IDX Complete")

  // Pause iff status.state === "In Progress" (even when workerLoaded/running true on complete or standby cards).
  assert.equal(hasBtn(cardByName("live-partial-folder"), "Pause"), true)
  assert.equal(hasBtn(cardByName("live-partial-folder"), "Start"), false)
  assert.equal(hasBtn(cardByName("idle-partial-folder"), "Pause"), false)
  assert.equal(hasBtn(cardByName("root-fallback-db"), "Pause"), false)
  assert.equal(cardByName("live-partial-folder").querySelector(".indexing-status-badge")?.textContent, "IDX 25% 1/4")
  assert.equal(
    cardByName("idle-partial-folder").querySelector(".globe-status-detail")?.textContent,
    "Paused by user after timeout",
  )

  // Reclaimable pill and activity badges from canonical relPath & dbPath matching (no active[].dbPath).
  assert.equal(
    cardByName("root-fallback-db").querySelector(".globe-reclaimable-pill")?.textContent,
    "~2.50 GiB reclaimable",
  )
  const rootBadges = [...cardByName("root-fallback-db").querySelectorAll(".globe-activity-pill")].map(
    (el) => el.textContent,
  )
  assert.ok(rootBadges.includes("Root fallback running"))
  const liveBadges = [...cardByName("live-partial-folder").querySelectorAll(".globe-activity-pill")].map(
    (el) => el.textContent,
  )
  assert.ok(liveBadges.includes("Fleet: indexing"), JSON.stringify(liveBadges))
  assert.ok(liveBadges.includes("Compacting"), JSON.stringify(liveBadges))
  const partialBadges = [...cardByName("idle-partial-folder").querySelectorAll(".globe-activity-pill")].map(
    (el) => el.textContent,
  )
  assert.ok(partialBadges.includes("prune queued"), JSON.stringify(partialBadges))

  // External card disabling: all mutating buttons disabled, Use in This Tab no-op, merge chip disabled.
  const ext = cardByName("external-db")
  assert.ok(ext.textContent?.includes("External workspace"))
  for (const label of ["Use in This Tab", "Start", "Re-scan", "Compact", "Prune", "Clear", "Delete"]) {
    assert.equal(btn(ext, label).disabled, true, `external ${label} should be disabled`)
  }
  const overridesBefore = tabOverrides.length
  btn(ext, "Use in This Tab").click()
  await Promise.resolve()
  assert.equal(tabOverrides.length, overridesBefore)
  assert.equal(sent.filter((m) => m.type === "vectorDatabaseAction").length, 0)

  btn(root, "Merge DBs").click()
  await Promise.resolve()
  const mergeChips = [...root.querySelectorAll(".globe-panel .globe-folder-chip")]
  const extChip = mergeChips.find((c) => c.textContent?.includes("external-db")) as HTMLButtonElement | undefined
  assert.ok(extChip)
  assert.equal(extChip.disabled, true)
  // Clicking external chip doesn't select it.
  extChip.click()
  await Promise.resolve()
  assert.equal(extChip.getAttribute("aria-pressed"), "false")
  btn(root, "Cancel").click()
  await Promise.resolve()

  // Use in This Tab sets collectionId for virtual and physical.
  btn(cardByName("virtual-collection-db"), "Use in This Tab").click()
  await Promise.resolve()
  assert.equal(tabOverrides.at(-1)?.override?.collectionId, "col-virt-1")
  btn(cardByName("physical-snapshot-db"), "Use in This Tab").click()
  await Promise.resolve()
  assert.equal(tabOverrides.at(-1)?.override?.collectionId, "phys-1")

  // Fleet bar: priority pre-populated from active tab includePaths.
  const fleetBar = root.querySelector(".globe-fleet-bar")!
  assert.ok(fleetBar)
  const priorityInput = fleetBar.querySelector('input[data-slot="input-input"]') as HTMLInputElement
  assert.ok(priorityInput)
  assert.equal(priorityInput.value, "packages/opencode")

  // Totals line and maintenance summary rendered from canonical totals.
  assert.ok(fleetBar.querySelector(".globe-fleet-totals")?.textContent?.includes("Total 3.00 GiB"))
  assert.ok(
    fleetBar.querySelector(".globe-fleet-maint")?.textContent?.includes("1 maintenance running · 2 maintenance queued"),
  )

  // Running job progress text from canonical fields + error cap 5 + root fallback + failed count.
  const jobEl = fleetBar.querySelector('[data-job-id="fleet-job-1"]')!
  assert.ok(jobEl)
  const jobText = jobEl.textContent ?? ""
  assert.ok(jobText.includes("2 / 5 folders"), jobText)
  assert.ok(jobText.includes("Workspace root (fallback)"), jobText)
  assert.ok(jobText.includes("2 priority · 3 background queued"), jobText)
  assert.ok(jobText.includes("5 failed"), jobText)
  assert.ok(jobText.includes("Root fallback: running"), jobText)
  assert.ok(jobText.includes(`Reclaimed 1.00 GiB`), jobText)
  assert.equal(jobEl.querySelectorAll(".globe-fleet-error-line").length, 5)

  // Per-job cancel posts exact message.
  btn(jobEl as HTMLElement, "Cancel").click()
  await Promise.resolve()
  assert.deepEqual(fleetMessages().at(-1), { type: "vectorDatabaseFleet", action: "cancel", jobId: "fleet-job-1" })
  // Mutation response with message clears the busy state set by per-job Cancel.
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    databases: rows,
    fleet: [runningJob, finishedJob],
    activeMaintenanceCount: 3,
    maintenance,
    message: "Cancelled job fleet-job-1.",
  })
  await Promise.resolve()

  // Index Missing & Partial posts explicit includePaths of partial/error/missing folders (never root or external or empty).
  sent.length = 0
  btn(fleetBar, "Index Missing & Partial").click()
  await Promise.resolve()
  const missingMsg = fleetMessages().at(-1)!
  assert.equal(missingMsg.action, "index")
  assert.equal(missingMsg.includeRootFallback, false)
  assert.deepEqual(missingMsg.priorityPaths, ["packages/opencode"])
  assert.ok(Array.isArray(missingMsg.includePaths) && missingMsg.includePaths.includes("packages/partial"))
  assert.ok(
    missingMsg.includePaths!.includes("packages/unindexed"),
    "unindexed catalog subfolder included in missing list",
  )
  assert.ok(!missingMsg.includePaths!.includes("packages/empty"), "complete 0-chunk folder excluded from missing list")
  assert.ok(!missingMsg.includePaths!.includes("."))

  // busyId must NOT block polling while a card is In Progress and tab visible.
  const reqBefore = reqCount()
  for (const fn of intervals.values()) fn()
  assert.equal(reqCount(), reqBefore + 1, "polling continues while fleet mutation busyId is set")
  // Poll response without message does not clear mutation busy state; mutation response with message does.
  assert.equal(btn(fleetBar, "Index All Folders").disabled, true)
  load()
  await Promise.resolve()
  assert.equal(btn(fleetBar, "Index All Folders").disabled, true, "non-mutation poll response does not clear busyId")
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    databases: rows,
    fleet: [runningJob, finishedJob],
    activeMaintenanceCount: 3,
    maintenance,
    message: "Queued indexing",
  })
  await Promise.resolve()
  assert.equal(btn(fleetBar, "Index All Folders").disabled, false, "mutation response message clears busyId")

  // Invalid priority input shows error and prevents Index buttons from posting anything; "." never sent.
  sent.length = 0
  setInput(priorityInput, "../secret, /abs, .")
  await Promise.resolve()
  assert.equal(btn(fleetBar, "Index All Folders").disabled, true)
  assert.equal(btn(fleetBar, "Index Missing & Partial").disabled, true)
  btn(fleetBar, "Index All Folders").click()
  await Promise.resolve()
  assert.equal(fleetMessages().length, 0)

  // Valid custom priority input + Index All Folders payload.
  setInput(priorityInput, " packages/kilo-vscode , packages/opencode ")
  await Promise.resolve()
  btn(fleetBar, "Index All Folders").click()
  await Promise.resolve()
  assert.deepEqual(fleetMessages().at(-1), {
    type: "vectorDatabaseFleet",
    action: "index",
    includeRootFallback: false,
    priorityPaths: ["packages/kilo-vscode", "packages/opencode"],
  })

  // Clean & Compact All and Cancel Queue payloads.
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    databases: rows,
    fleet: [runningJob, finishedJob],
    activeMaintenanceCount: 3,
    maintenance,
    message: "Queued indexing for all folders.",
  })
  await Promise.resolve()
  btn(fleetBar, "Clean & Compact All").click()
  await Promise.resolve()
  assert.deepEqual(fleetMessages().at(-1), { type: "vectorDatabaseFleet", action: "clean" })
  btn(fleetBar, "Cancel Queue").click()
  await Promise.resolve()
  assert.deepEqual(fleetMessages().at(-1), { type: "vectorDatabaseFleet", action: "cancel" })

  // Dismiss finished banner -> stays dismissed across polls, new finished job id still appears.
  const finishedEl = fleetBar.querySelector('[data-job-id="finished-job-1"].globe-fleet-finished')
  assert.ok(finishedEl)
  btn(finishedEl as HTMLElement, "Dismiss").click()
  await Promise.resolve()
  assert.equal(fleetBar.querySelector('[data-job-id="finished-job-1"].globe-fleet-finished'), null)
  load([runningJob, finishedJob])
  await Promise.resolve()
  assert.equal(fleetBar.querySelector('[data-job-id="finished-job-1"].globe-fleet-finished'), null)
  const secondFinished: FleetJobSnapshot = {
    ...finishedJob,
    id: "finished-job-2",
    state: "completed",
    failed: 0,
    errors: [],
  }
  load([secondFinished, runningJob, finishedJob])
  await Promise.resolve()
  assert.ok(fleetBar.querySelector('[data-job-id="finished-job-2"].globe-fleet-finished'))

  // Fleet bar open -> closed toggle from same control hides body with display: none rule contract ([hidden]).
  const toggle = fleetBar.querySelector("button[aria-controls]") as HTMLButtonElement
  const bodyId = toggle.getAttribute("aria-controls")!
  const bodyEl = root.querySelector(`#${bodyId}`) as HTMLElement
  assert.ok(bodyEl)
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  toggle.click()
  await Promise.resolve()
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(bodyEl.hidden, true)
  toggle.click()
  await Promise.resolve()
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(bodyEl.hidden, false)

  // Cached error with empty databases does not clear existing cards.
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 0,
    databases: [],
    error: "Backend temporarily unavailable",
  })
  await Promise.resolve()
  assert.equal(root.querySelectorAll(".globe-card").length, rows.length, "cards retained on transient error refresh")

  // Clear lingering __fleet__ busy from Cancel Queue above.
  postMutationDone("Idle")
  await Promise.resolve()

  // P2-1: external cards never show Active in this tab even with empty includePaths override.
  setTabPaths([])
  await Promise.resolve()
  const extWithEmptyScope = cardByName("external-db")
  assert.equal(extWithEmptyScope.querySelector(".globe-badge--active"), null)
  assert.equal(extWithEmptyScope.classList.contains("globe-card--active"), false)
  assert.equal(hasBtn(extWithEmptyScope, "Active in This Tab"), false)
  assert.equal(btn(extWithEmptyScope, "Use in This Tab").disabled, true)
  assert.ok(btn(cardByName("root-fallback-db"), "Active in This Tab"), "in-workspace root matches empty scope override")
  setTabPaths(["packages/opencode"])
  await Promise.resolve()

  // P1: whole-workspace / source-ID virtual cards block folder-targeting actions in UI and runAction guard.
  sent.length = 0
  const wholeVirt = cardByName("whole-workspace-virtual")
  for (const label of ["Start", "Re-scan", "Compact", "Prune", "Clear"]) {
    const b = btn(wholeVirt, label)
    assert.equal(b.disabled, true, `whole virtual ${label} disabled`)
    assert.ok(b.getAttribute("title")?.includes("no explicit folder scope"), `tooltip for ${label}`)
  }
  assert.equal(btn(wholeVirt, "Use in This Tab").disabled, false)
  assert.equal(btn(wholeVirt, "Delete").disabled, false)
  for (const label of ["Start", "Re-scan", "Compact", "Prune", "Clear"]) {
    btn(wholeVirt, label).click()
    const bypass = btn(wholeVirt, label)
    bypass.disabled = false
    bypass.click()
    bypass.disabled = true
  }
  await Promise.resolve()
  assert.equal(mutationCount(), 0, "no mutation posted by blocked whole-virtual clicks or synthetic bypass")
  assert.equal(hasBtn(cardByName("whole-workspace-virtual"), "Confirm Clear?"), false)

  const pauseVirt = cardByName("source-ids-virtual-in-progress")
  const pauseButton = btn(pauseVirt, "Pause")
  assert.equal(pauseButton.disabled, true)
  assert.ok(pauseButton.getAttribute("title")?.includes("no explicit folder scope"))
  pauseButton.disabled = false
  pauseButton.click()
  pauseButton.disabled = true
  await Promise.resolve()
  assert.equal(mutationCount(), 0, "blocked virtual pause posts nothing even when synthetically enabled")

  btn(wholeVirt, "Use in This Tab").click()
  await Promise.resolve()
  assert.equal(tabOverrides.at(-1)?.override?.collectionId, "col-virt-whole")
  assert.equal(mutationCount(), 0, "Use in This Tab posts no databaseAction/fleet mutation")

  btn(wholeVirt, "Delete").click()
  await Promise.resolve()
  assert.equal(mutationCount(), 0, "first Delete click only asks confirmation")
  btn(cardByName("whole-workspace-virtual"), "Confirm Remove?").click()
  await Promise.resolve()
  assert.deepEqual(
    sent.filter((m) => m.type === "vectorDatabaseAction"),
    [{ type: "vectorDatabaseAction", id: "col-virt-whole", action: "delete" }],
  )
  assert.equal(fleetMessages().length, 0)
  postMutationDone("Removed collection")
  await Promise.resolve()

  // P1: non-root virtual Start/Re-scan route through fleet with explicit includePaths (including unindexed pkg/b).
  sent.length = 0
  btn(cardByName("scoped-virtual-ab"), "Start").click()
  await Promise.resolve()
  assert.deepEqual(fleetMessages(), [
    { type: "vectorDatabaseFleet", action: "index", includePaths: ["pkg/a", "pkg/b"], includeRootFallback: false },
  ])
  assert.equal(sent.filter((m) => m.type === "vectorDatabaseAction").length, 0)
  assert.equal(btn(fleetBar, "Index All Folders").disabled, true, "virtual Start marks fleet busy cleanly")
  postMutationDone("Queued indexing for 2 folders.")
  await Promise.resolve()
  assert.equal(btn(fleetBar, "Index All Folders").disabled, false, "fleet mutation response clears busyId cleanly")

  sent.length = 0
  btn(cardByName("scoped-virtual-ab"), "Re-scan").click()
  await Promise.resolve()
  assert.deepEqual(fleetMessages(), [
    { type: "vectorDatabaseFleet", action: "rescan", includePaths: ["pkg/a", "pkg/b"], includeRootFallback: false },
  ])
  assert.equal(sent.filter((m) => m.type === "vectorDatabaseAction").length, 0)
  postMutationDone("Queued rescan for 2 folders.")
  await Promise.resolve()
  assert.equal(btn(fleetBar, "Index All Folders").disabled, false)

  // Non-root virtual Compact/Prune stay on existing vectorDatabaseAction path.
  sent.length = 0
  btn(cardByName("scoped-virtual-ab"), "Compact").click()
  await Promise.resolve()
  assert.deepEqual(
    sent.filter((m) => m.type === "vectorDatabaseAction"),
    [{ type: "vectorDatabaseAction", id: "col-virt-multi", action: "compact" }],
  )
  assert.equal(fleetMessages().length, 0)
  postMutationDone("Compact queued.")
  await Promise.resolve()

  sent.length = 0
  btn(cardByName("scoped-virtual-ab"), "Prune").click()
  await Promise.resolve()
  assert.deepEqual(
    sent.filter((m) => m.type === "vectorDatabaseAction"),
    [{ type: "vectorDatabaseAction", id: "col-virt-multi", action: "prune" }],
  )
  assert.equal(fleetMessages().length, 0)
  postMutationDone("Prune queued.")
  await Promise.resolve()

  // P2-2: merge drawer blocks adding unselected external chips and prunes external/missing selected IDs.
  const isMergeOpen = () =>
    [...root.querySelectorAll(".globe-panel")].some((p) => p.textContent?.includes("Merge Vector Databases"))
  if (!isMergeOpen()) {
    btn(root, "Merge DBs").click()
    await Promise.resolve()
  }
  const mergePanel = () => {
    const found = [...root.querySelectorAll(".globe-panel")].find((p) =>
      p.textContent?.includes("Merge Vector Databases"),
    )
    assert.ok(found, "merge drawer open")
    return found
  }
  const chipFor = (name: string) => {
    const chip = [...mergePanel().querySelectorAll(".globe-folder-chip")].find((c) => c.textContent?.includes(name))
    assert.ok(chip, `merge chip ${name}`)
    return chip as HTMLButtonElement
  }
  const selectedLabel = () =>
    [...mergePanel().querySelectorAll(".globe-label")].find((el) =>
      el.textContent?.includes("Select Databases to Merge"),
    )?.textContent ?? ""

  assert.equal(chipFor("external-db").disabled, true)
  chipFor("external-db").click()
  await Promise.resolve()
  assert.equal(chipFor("external-db").getAttribute("aria-pressed"), "false")

  chipFor("idle-partial-folder").click()
  chipFor("zero-chunk-complete").click()
  await Promise.resolve()
  assert.ok(selectedLabel().includes("2 selected"), selectedLabel())

  const extFlipRows = rows.map((r) => (r.id === "folder-partial" ? { ...r, inWorkspace: false } : r))
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    databases: extFlipRows,
  })
  await Promise.resolve()
  assert.ok(selectedLabel().includes("1 selected"), `external selected ID pruned: ${selectedLabel()}`)
  assert.equal(chipFor("idle-partial-folder").getAttribute("aria-pressed"), "false")
  assert.equal(chipFor("idle-partial-folder").disabled, true)

  const withoutZeroRows = extFlipRows.filter((r) => r.id !== "zero-db")
  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    databases: withoutZeroRows,
  })
  await Promise.resolve()
  assert.ok(selectedLabel().includes("0 selected"), `missing selected ID pruned: ${selectedLabel()}`)

  post({
    type: "vectorDatabasesLoaded",
    workspacePath: "/repo",
    lancedbDirectory: "/tmp/lance",
    totalDiskBytes: 3 * GiB,
    databases: extFlipRows,
  })
  await Promise.resolve()
  assert.ok(selectedLabel().includes("0 selected"), "pruned IDs do not resurrect on later refresh")

  chipFor("zero-chunk-complete").click()
  chipFor("virtual-collection-db").click()
  await Promise.resolve()
  assert.ok(selectedLabel().includes("2 selected"), selectedLabel())
  assert.equal(mergePanel().querySelector(".globe-banner--error"), null)
  const mergeNameInput = mergePanel().querySelector('input[data-slot="input-input"]') as HTMLInputElement
  assert.ok(mergeNameInput)
  setInput(mergeNameInput, "Safe merge")
  await Promise.resolve()
  const submitMerge = btn(mergePanel(), "Merge Selected (2)")
  assert.equal(submitMerge.disabled, false)
  submitMerge.click()
  await Promise.resolve()
  const mergePosted = sent.filter((m) => m.type === "mergeVectorDatabases").at(-1)
  assert.ok(mergePosted)
  assert.deepEqual(mergePosted.sourceIds, ["zero-db", "col-virt-1"])
  assert.ok(
    mergePosted.sourceIds.every((id) => extFlipRows.find((d) => d.id === id)?.inWorkspace !== false),
    "submitted sourceIds contain zero external databases",
  )
  postMutationDone("Merged safely")
  await Promise.resolve()
  assert.equal(
    [...root.querySelectorAll(".globe-panel")].some((p) => p.textContent?.includes("Merge Vector Databases")),
    false,
    "successful merge closes drawer",
  )

  if (!isMergeOpen()) {
    btn(root, "Merge DBs").click()
    await Promise.resolve()
  }
  assert.ok(selectedLabel().includes("0 selected"), selectedLabel())
  btn(mergePanel(), "Cancel").click()
  await Promise.resolve()
  assert.equal(
    [...root.querySelectorAll(".globe-panel")].some((p) => p.textContent?.includes("Merge Vector Databases")),
    false,
    "Cancel closes merge drawer",
  )

  // Active tab embedding profile flows from GlobeView into fleet actions.
  sent.length = 0
  setTabProfile({ provider: "openai", model: "other-embed", dimension: 1024 })
  await Promise.resolve()
  const profiledMissing = btn(fleetBar, "Index Missing & Partial")
  assert.equal(profiledMissing.disabled, false, "profile mismatch re-enables Index Missing & Partial")
  profiledMissing.click()
  await Promise.resolve()
  const profiledMsg = fleetMessages().at(-1)!
  assert.equal(profiledMsg.action, "index")
  assert.equal(profiledMsg.provider, "openai")
  assert.equal(profiledMsg.model, "other-embed")
  assert.equal(profiledMsg.dimension, 1024)
  assert.ok(profiledMsg.includePaths?.includes("packages/opencode"))

  dispose()
  assert.equal(intervals.size, 0, "poll interval cleaned up on unmount")
  console.log("GLOBE_FLEET_FIXTURE_OK")
} finally {
  // Ensure happy-dom timers don't keep child process alive.
}
