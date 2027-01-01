import {
  Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
  onMount,
} from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import { Icon } from "@kilocode/kilo-ui/icon"
import { IconButton } from "@kilocode/kilo-ui/icon-button"
import { Select } from "@kilocode/kilo-ui/select"
import { Switch } from "@kilocode/kilo-ui/switch"
import { TextField } from "@kilocode/kilo-ui/text-field"
import { Tooltip } from "@kilocode/kilo-ui/tooltip"
import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import { useVSCode } from "../../context/vscode"
import { useServer } from "../../context/server"
import { useSession } from "../../context/session"
import { useTabConfig } from "../../context/tab-config"
import { useIndexing } from "../../context/indexing"
import { COMPOSER } from "../../context/session-model-store"
import { compactIndexingOverride } from "../../context/tab-config-utils"
import type {
  ExtensionMessage,
  FleetDatabaseActionInput,
  FleetJobSnapshot,
  IndexingProvider,
  IndexingWatcherMode,
  MaintenanceQueueSnapshot,
  VectorDatabaseEntry,
} from "../../types/messages"
import { INDEXING_PROVIDERS } from "../settings/indexing-providers"
import {
  buildOverrideForDatabase,
  findAutoSlicePreview,
  formatDiskBytes,
  formatDiskBytesTitle,
  globeStatusPresentation,
  isDatabaseActiveForTab,
  validateMergeSelection,
} from "./globe-helpers"
import {
  EMPTY_MAINTENANCE,
  cardActivityBadges,
  cardScopePills,
  isVirtualFolderActionBlocked,
  kindLabelForDatabase,
  normalizeFleetProfile,
  profilePresentation,
  reclaimablePill,
  shouldPollFleet,
  upsertFleetJob,
} from "./globe-fleet"
import GlobeFleetBar from "./GlobeFleetBar"
import GlobeCardActions from "./GlobeCardActions"
import "./globe.css"

export interface GlobeViewProps {
  onClose?: () => void
}

const WATCHER_MODES: Array<{ value: IndexingWatcherMode; label: string }> = [
  { value: "live", label: "Live (auto-watch edits)" },
  { value: "manual", label: "Manual (re-scan on demand)" },
]

function isRemoteSessionID(id: string | undefined): id is string {
  return Boolean(id && id !== COMPOSER && !id.startsWith("cloud:") && !/^(?:sidebar-)?pending:/.test(id))
}

const GlobeView: Component<GlobeViewProps> = (props) => {
  const vscode = useVSCode()
  const server = useServer()
  const session = useSession()
  const tabConfig = useTabConfig()
  const indexing = useIndexing()

  const [loading, setLoading] = createSignal(true)
  const [hasFreshData, setHasFreshData] = createSignal(false)
  const [busyId, setBusyId] = createSignal<string | null>(null)
  const [databases, setDatabases] = createSignal<VectorDatabaseEntry[]>([])
  const [diskTotals, setDiskTotals] = createSignal<{
    totalDiskBytes: number
    workspaceDiskBytes?: number
    snapshotDiskBytes?: number
    externalDiskBytes?: number
    reclaimableBytes?: number
  }>({ totalDiskBytes: 0 })
  const totalDiskBytes = createMemo(() => diskTotals().totalDiskBytes)
  const [fleetJobs, setFleetJobs] = createSignal<FleetJobSnapshot[]>([])
  const [activeMaintenanceCount, setActiveMaintenanceCount] = createSignal(0)
  const [maintenanceSnap, setMaintenanceSnap] = createSignal<MaintenanceQueueSnapshot>(EMPTY_MAINTENANCE)
  let busyTimer: ReturnType<typeof setTimeout> | undefined
  const clearBusy = () => {
    if (busyTimer !== undefined) {
      clearTimeout(busyTimer)
      busyTimer = undefined
    }
    setBusyId(null)
  }
  const markBusy = (id: string) => {
    clearBusy()
    setBusyId(id)
    busyTimer = setTimeout(() => {
      busyTimer = undefined
      setBusyId(null)
    }, 20_000)
  }
  const applyListTotals = (msg: Extract<ExtensionMessage, { type: "vectorDatabasesLoaded" }>) => {
    setDatabases(msg.databases)
    setDiskTotals({
      totalDiskBytes: msg.totalDiskBytes,
      workspaceDiskBytes: msg.workspaceDiskBytes,
      snapshotDiskBytes: msg.snapshotDiskBytes,
      externalDiskBytes: msg.externalDiskBytes,
      reclaimableBytes: msg.reclaimableBytes,
    })
  }
  const [lancedbDirectory, setLancedbDirectory] = createSignal("")
  const [notice, setNotice] = createSignal<{ kind: "info" | "error"; text: string } | null>(null)
  const [confirmKey, setConfirmKey] = createSignal<string | null>(null)
  const [filterText, setFilterText] = createSignal("")
  const [pendingDrawer, setPendingDrawer] = createSignal<"create" | "merge" | null>(null)

  const providerLabelId = createUniqueId()
  const watcherLabelId = createUniqueId()

  // Create panel state
  const [showCreate, setShowCreate] = createSignal(false)
  const [createName, setCreateName] = createSignal("")
  const [createWholeWorkspace, setCreateWholeWorkspace] = createSignal(false)
  const [createPaths, setCreatePaths] = createSignal<string[]>([])
  const [customPath, setCustomPath] = createSignal("")
  const [customPathError, setCustomPathError] = createSignal<string | undefined>(undefined)
  const [createProvider, setCreateProvider] = createSignal<IndexingProvider>("openai-compatible")
  const [createModel, setCreateModel] = createSignal("")
  const [createDimension, setCreateDimension] = createSignal("")
  const [createDimensionError, setCreateDimensionError] = createSignal<string | undefined>(undefined)
  const [createWatcherMode, setCreateWatcherMode] = createSignal<IndexingWatcherMode>("live")
  const [createStartNow, setCreateStartNow] = createSignal(true)
  const [createTouched, setCreateTouched] = createSignal(false)

  // Merge panel state
  const [showMerge, setShowMerge] = createSignal(false)
  const [mergeName, setMergeName] = createSignal("")
  const [mergeSelectedIds, setMergeSelectedIds] = createSignal<string[]>([])
  const [mergeMode, setMergeMode] = createSignal<"virtual" | "physical">("virtual")

  const scopeId = createMemo(
    () => tabConfig?.tabId() ?? session.currentSessionID() ?? session.draftSessionID() ?? COMPOSER,
  )
  const currentTabOverride = createMemo(() => session.sessionIndexing(scopeId()))
  const activeTabTitle = createMemo(() => {
    const id = scopeId()
    const match = session.sessions().find((s) => s.id === id)
    if (match?.title) return match.title
    return isRemoteSessionID(id) ? `Session ${id.slice(0, 8)}` : "New tab (draft)"
  })

  const refresh = () => {
    setLoading(true)
    vscode.postMessage({ type: "requestVectorDatabases" })
  }

  const seedCreateDefaults = () => {
    const base = tabConfig?.importedBaseConfig().indexing
    if (base?.provider) setCreateProvider(base.provider)
    setCreateModel(base?.model ?? "")
    setCreateDimension(base?.dimension ? String(base.dimension) : "")
    if (base?.watcherMode) setCreateWatcherMode(base.watcherMode)
    setCreateTouched(false)
  }

  // Keep Create DB defaults aligned when imported base config arrives asynchronously after mount.
  createEffect(() => {
    const base = tabConfig?.importedBaseConfig().indexing
    if (!base || createTouched()) return
    if (base.provider) setCreateProvider(base.provider)
    if (base.model !== undefined) setCreateModel(base.model ?? "")
    if (base.dimension !== undefined) setCreateDimension(base.dimension ? String(base.dimension) : "")
    if (base.watcherMode) setCreateWatcherMode(base.watcherMode)
  })

  const createAutoSlicePreview = createMemo(() => {
    if (createWholeWorkspace()) return null
    const dimNum = Number(createDimension().trim())
    return findAutoSlicePreview({
      databases: databases(),
      includePaths: createPaths(),
      provider: createProvider(),
      modelId: createModel(),
      dimension: Number.isInteger(dimNum) && dimNum > 0 ? dimNum : undefined,
    })
  })

  const onCachedLoaded = (msg: Extract<ExtensionMessage, { type: "vectorDatabasesLoaded" }>) => {
    if (!msg.error || msg.databases.length > 0) applyListTotals(msg)
    setFleetJobs(msg.fleet ?? [])
    setActiveMaintenanceCount(msg.activeMaintenanceCount ?? 0)
    setMaintenanceSnap(msg.maintenance ?? EMPTY_MAINTENANCE)
    if (msg.lancedbDirectory) setLancedbDirectory(msg.lancedbDirectory)
  }

  const onFreshLoaded = (msg: Extract<ExtensionMessage, { type: "vectorDatabasesLoaded" }>) => {
    if (msg.message !== undefined || msg.error !== undefined) clearBusy()
    if (!msg.error) setHasFreshData(true)
    if (!msg.error || msg.databases.length > 0) applyListTotals(msg)
    setFleetJobs((prev) => (msg.fleet ? msg.fleet : msg.job ? upsertFleetJob(prev, msg.job) : prev))
    if (msg.activeMaintenanceCount !== undefined) setActiveMaintenanceCount(msg.activeMaintenanceCount)
    if (msg.maintenance) setMaintenanceSnap(msg.maintenance)
    if (msg.lancedbDirectory) setLancedbDirectory(msg.lancedbDirectory)
    const submitted = pendingDrawer()
    if (submitted) {
      setPendingDrawer(null)
      if (!msg.error) closeSubmittedDrawer(submitted)
    }
    if (msg.error) setNotice({ kind: "error", text: msg.error })
    else if (msg.message) setNotice({ kind: "info", text: msg.message })
  }

  const closeSubmittedDrawer = (submitted: "create" | "merge") => {
    if (submitted === "merge") {
      setMergeName("")
      setMergeSelectedIds([])
      setShowMerge(false)
      return
    }
    setCreateName("")
    setCreatePaths([])
    setCreateWholeWorkspace(false)
    setCustomPath("")
    setCustomPathError(undefined)
    setCreateDimensionError(undefined)
    setShowCreate(false)
  }

  onMount(() => {
    seedCreateDefaults()
    indexing.refreshSubfolders(isRemoteSessionID(scopeId()) ? scopeId() : null)
    refresh()

    const unsubscribe = vscode.onMessage((msg: ExtensionMessage) => {
      if (msg.type !== "vectorDatabasesLoaded") return
      setLoading(false)
      if (msg.cached) onCachedLoaded(msg)
      else onFreshLoaded(msg)
    })
    onCleanup(unsubscribe)
    onCleanup(() => clearBusy())
  })

  // Auto-reset two-step destructive confirmation after 6s or on Escape.
  createEffect(() => {
    if (!confirmKey()) return
    const timer = setTimeout(() => setConfirmKey(null), 6000)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirmKey(null)
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => {
      clearTimeout(timer)
      window.removeEventListener("keydown", onKeyDown)
    })
  })

  // Re-fetch when backend transitions from disconnected/connecting to connected so initial load recovers after cold boot.
  createEffect(
    on(
      server.isConnected,
      (connected, prev) => {
        if (!connected || prev !== false) return
        if ((!hasFreshData() || databases().length === 0) && !busyId()) {
          vscode.postMessage({ type: "requestVectorDatabases" })
        }
      },
      { defer: true },
    ),
  )

  // Auto-poll every 4s while visible and indexing/fleet/maintenance is active; busyId never blocks polling.
  onMount(() => {
    if (typeof document === "undefined") return
    const tick = () => {
      if (
        shouldPollFleet({
          databases: databases(),
          fleet: fleetJobs(),
          activeMaintenanceCount: activeMaintenanceCount(),
          maintenance: maintenanceSnap(),
          visibilityState: document.visibilityState || "visible",
          hidden: document.hidden,
        })
      ) {
        vscode.postMessage({ type: "requestVectorDatabases" })
      }
    }
    const timer = setInterval(tick, 4000)
    const onVisibility = () => {
      if (!document.hidden && document.visibilityState !== "hidden") tick()
    }
    document.addEventListener("visibilitychange", onVisibility)
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    })
  })

  const filteredDatabases = createMemo(() => {
    const q = filterText().trim().toLowerCase()
    if (!q) return databases()
    return databases().filter(
      (db) =>
        db.name.toLowerCase().includes(q) ||
        db.modelId.toLowerCase().includes(q) ||
        db.provider.toLowerCase().includes(q) ||
        db.includePaths.some((p) => p.toLowerCase().includes(q)),
    )
  })

  const toggleCreatePath = (folder: string) => {
    setCreateWholeWorkspace(false)
    setCreatePaths((prev) => (prev.includes(folder) ? prev.filter((p) => p !== folder) : [...prev, folder]))
  }

  const addCustomCreatePath = () => {
    const raw = customPath().trim()
    if (!raw) {
      setCustomPathError(undefined)
      return
    }
    const normalized = normalizeIncludePaths([raw])
    if (!normalized || normalized.length === 0) {
      setCustomPathError('Enter a workspace-relative folder path without ".." or leading "/".')
      return
    }
    setCustomPathError(undefined)
    setCreateWholeWorkspace(false)
    setCreatePaths((prev) => Array.from(new Set([...prev, ...normalized])))
    setCustomPath("")
  }

  const validateDimensionInput = (rawValue: string): number | undefined | null => {
    const trimmed = rawValue.trim()
    if (!trimmed) {
      setCreateDimensionError(undefined)
      return undefined
    }
    const num = Number(trimmed)
    if (!Number.isInteger(num) || num <= 0) {
      setCreateDimensionError("Dimension must be a positive whole number (e.g. 1024), or leave blank for Auto.")
      return null
    }
    setCreateDimensionError(undefined)
    return num
  }

  const handleCreateSubmit = () => {
    const paths = createWholeWorkspace() ? [] : (normalizeIncludePaths(createPaths()) ?? [])
    if (!createWholeWorkspace() && paths.length === 0) {
      setNotice({ kind: "error", text: "Select at least one folder or choose Whole Workspace." })
      return
    }
    const dim = validateDimensionInput(createDimension())
    if (dim === null) return
    markBusy("__create__")
    setPendingDrawer("create")
    setNotice(null)
    vscode.postMessage({
      type: "createVectorDatabase",
      name: createName().trim() || undefined,
      includePaths: paths,
      provider: createProvider(),
      model: createModel().trim() || undefined,
      dimension: dim,
      watcherMode: createWatcherMode(),
      startNow: createStartNow(),
    })
  }

  const mergeValidation = createMemo(() => validateMergeSelection(databases(), mergeSelectedIds(), mergeMode()))

  // Drop selected IDs that disappeared or became external so the merge drawer can never trap external rows.
  createEffect(
    on(
      databases,
      (list) => {
        const allowed = new Set(list.filter((d) => d.inWorkspace !== false).map((d) => d.id))
        setMergeSelectedIds((prev) =>
          prev.every((id) => allowed.has(id)) ? prev : prev.filter((id) => allowed.has(id)),
        )
      },
      { defer: true },
    ),
  )

  const toggleMergeSource = (id: string) => {
    const db = databases().find((d) => d.id === id)
    if (!db) return
    if (db.inWorkspace === false && !mergeSelectedIds().includes(id)) return
    setMergeSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleMergeSubmit = () => {
    const check = mergeValidation()
    if (!check.ok) {
      setNotice({ kind: "error", text: check.reason ?? "Invalid merge selection." })
      return
    }
    const name = mergeName().trim()
    if (!name) {
      setNotice({ kind: "error", text: "Enter a name for the merged database." })
      return
    }
    markBusy("__merge__")
    setPendingDrawer("merge")
    setNotice(null)
    vscode.postMessage({
      type: "mergeVectorDatabases",
      name,
      sourceIds: mergeSelectedIds(),
      mode: mergeMode(),
    })
  }

  const submitFleet = (input: FleetDatabaseActionInput) => {
    if (!server.isConnected()) {
      setNotice({ kind: "error", text: "Server is not connected yet." })
      return
    }
    markBusy("__fleet__")
    setNotice(null)
    vscode.postMessage({ type: "vectorDatabaseFleet", ...input })
  }

  const runAction = (id: string, action: "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete") => {
    const targetDb = databases().find((d) => d.id === id)
    if (!targetDb || targetDb.inWorkspace === false) return
    if (isVirtualFolderActionBlocked(targetDb, action)) return
    if (action === "clear" || action === "delete") {
      const key = `${id}:${action}`
      if (confirmKey() !== key) {
        setConfirmKey(key)
        return
      }
      setConfirmKey(null)
    } else {
      setConfirmKey(null)
    }
    if (
      targetDb.kind === "virtual" &&
      targetDb.includePaths.length > 0 &&
      (action === "start" || action === "rescan")
    ) {
      submitFleet({
        action: action === "start" ? "index" : "rescan",
        includePaths: [...targetDb.includePaths],
        includeRootFallback: false,
      })
      return
    }
    markBusy(id)
    setNotice(null)
    vscode.postMessage({ type: "vectorDatabaseAction", id, action })
  }

  const useInCurrentTab = (db: VectorDatabaseEntry) => {
    if (db.inWorkspace === false) return
    const id = scopeId()
    const next = compactIndexingOverride(buildOverrideForDatabase(db, currentTabOverride()))
    session.setSessionIndexing(next, id)
    if (isRemoteSessionID(id)) {
      indexing.requestStatus(id)
    } else if (next?.enabled === true) {
      indexing.rescan(undefined, next, id)
    } else {
      indexing.requestStatus(undefined, next, id)
    }
    setNotice({
      kind: "info",
      text: `Active tab "${activeTabTitle()}" now uses "${db.name}".`,
    })
  }

  const tabIncludePaths = createMemo(() => currentTabOverride()?.includePaths ?? [])
  const activeProfile = createMemo(() => {
    const base = tabConfig?.importedBaseConfig().indexing
    const override = currentTabOverride()
    const model = override != null && "model" in override ? override.model : base?.model
    const dimension = override != null && "dimension" in override ? override.dimension : base?.dimension
    return normalizeFleetProfile({
      provider: override?.provider ?? base?.provider ?? undefined,
      modelId: model ?? undefined,
      dimension: dimension ?? undefined,
    })
  })

  return (
    <div class="globe-view">
      <div class="globe-header">
        <div class="globe-header-left">
          <Show when={props.onClose}>
            <Tooltip value="Back to Chat" placement="bottom">
              <IconButton icon="arrow-left" size="small" variant="ghost" aria-label="Back" onClick={props.onClose} />
            </Tooltip>
          </Show>
          <Icon name="globe" size="small" />
          <h2 class="globe-title">Globe — Vector Databases</h2>
          <span class="globe-storage-pill" title={formatDiskBytesTitle(totalDiskBytes())}>
            {formatDiskBytes(totalDiskBytes())}
          </span>
        </div>
        <div class="globe-header-actions">
          <Button
            size="small"
            variant={showCreate() ? "primary" : "secondary"}
            onClick={() => {
              setShowMerge(false)
              if (!showCreate()) seedCreateDefaults()
              setShowCreate((v) => !v)
            }}
          >
            + Create DB
          </Button>
          <Button
            size="small"
            variant={showMerge() ? "primary" : "secondary"}
            onClick={() => {
              setShowCreate(false)
              setShowMerge((v) => !v)
            }}
          >
            Merge DBs
          </Button>
          <Tooltip value="Refresh" placement="bottom">
            <IconButton
              icon="reset"
              size="small"
              variant="ghost"
              aria-label="Refresh vector databases"
              onClick={refresh}
            />
          </Tooltip>
        </div>
      </div>

      <div class="globe-subbar">
        <span>
          Current tab: <strong>{activeTabTitle()}</strong> — click <strong>Use in This Tab</strong> on any database
          below to bind it without affecting other tabs.
        </span>
        <Button
          size="small"
          variant="ghost"
          onClick={() => vscode.postMessage({ type: "openSettingsPanel", tab: "indexing" })}
        >
          Tab Indexing Settings
        </Button>
      </div>

      <div class="globe-body">
        <Show when={notice()}>
          {(n) => (
            <div class={`globe-banner globe-banner--${n().kind}`} role={n().kind === "error" ? "alert" : "status"}>
              <span>{n().text}</span>
              <IconButton
                icon="close"
                size="small"
                variant="ghost"
                aria-label="Dismiss"
                onClick={() => setNotice(null)}
              />
            </div>
          )}
        </Show>

        <GlobeFleetBar
          databases={databases}
          subfolders={indexing.subfolders}
          subfoldersLoaded={indexing.subfoldersLoaded}
          profile={activeProfile}
          tabIncludePaths={tabIncludePaths}
          fleet={fleetJobs}
          maintenance={maintenanceSnap}
          activeMaintenanceCount={activeMaintenanceCount}
          totals={diskTotals}
          busy={() => busyId() === "__fleet__"}
          onFleetAction={submitFleet}
          onNotice={(text) => setNotice({ kind: "info", text })}
        />

        {/* Create Vector Database Drawer */}
        <Show when={showCreate()}>
          <div class="globe-panel">
            <h3 class="globe-panel-title">Create Vector Database</h3>
            <p class="globe-panel-desc">
              Pick a single project folder, a custom combination of folders, or the whole workspace. Folder stores are
              shared automatically across tabs and collections using the same embedding model.
            </p>
            <div class="globe-field">
              <TextField
                label="Database Name (optional)"
                value={createName()}
                placeholder="e.g. uniStem + Shared Libs"
                onInput={(e: InputEvent) => setCreateName((e.currentTarget as HTMLInputElement).value)}
              />
            </div>

            <div class="globe-field">
              <span class="globe-label">Folders to Include</span>
              <div class="globe-folder-list">
                <button
                  type="button"
                  aria-pressed={createWholeWorkspace()}
                  class={`globe-folder-chip ${createWholeWorkspace() ? "globe-folder-chip--selected" : ""}`}
                  onClick={() => {
                    const next = !createWholeWorkspace()
                    setCreateWholeWorkspace(next)
                    if (next) setCreatePaths([])
                  }}
                >
                  Whole Workspace (all folders)
                </button>
                <Show
                  when={indexing.subfoldersLoaded()}
                  fallback={<span class="globe-label">Loading workspace subfolders…</span>}
                >
                  <For each={indexing.subfolders()}>
                    {(folder) => {
                      const selected = () => !createWholeWorkspace() && createPaths().includes(folder)
                      return (
                        <button
                          type="button"
                          aria-pressed={selected()}
                          class={`globe-folder-chip ${selected() ? "globe-folder-chip--selected" : ""}`}
                          onClick={() => toggleCreatePath(folder)}
                        >
                          {selected() ? "✓ " : ""}
                          {folder}
                        </button>
                      )
                    }}
                  </For>
                </Show>
                <For each={createPaths().filter((p) => !indexing.subfolders().includes(p))}>
                  {(extra) => (
                    <button
                      type="button"
                      aria-pressed={true}
                      class="globe-folder-chip globe-folder-chip--selected"
                      onClick={() => toggleCreatePath(extra)}
                    >
                      ✓ {extra}
                    </button>
                  )}
                </For>
              </div>
              <div class="globe-custom-row">
                <TextField
                  label="Add custom subfolder path"
                  hideLabel
                  value={customPath()}
                  error={customPathError()}
                  validationState={customPathError() ? "invalid" : "valid"}
                  placeholder="Add custom subfolder path (e.g. apps/web)"
                  onInput={(e: InputEvent) => {
                    setCustomPath((e.currentTarget as HTMLInputElement).value)
                    setCustomPathError(undefined)
                  }}
                  onKeyDown={(e: KeyboardEvent) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      addCustomCreatePath()
                    }
                  }}
                />
                <Button size="small" variant="secondary" onClick={addCustomCreatePath}>
                  Add
                </Button>
              </div>
            </div>

            <div class="globe-field-grid">
              <div class="globe-field">
                <span id={providerLabelId} class="globe-label">
                  Provider
                </span>
                <Select
                  options={INDEXING_PROVIDERS}
                  current={INDEXING_PROVIDERS.find((p) => p.value === createProvider())}
                  value={(item) => item.value}
                  label={(item) => item.label}
                  onSelect={(item) => {
                    if (!item) return
                    setCreateTouched(true)
                    setCreateProvider(item.value)
                  }}
                  variant="secondary"
                  size="small"
                  triggerProps={{ "aria-labelledby": providerLabelId }}
                />
              </div>
              <div class="globe-field">
                <TextField
                  label="Embedding Model"
                  value={createModel()}
                  placeholder="e.g. qwen/qwen3-embedding-8b"
                  description="Model IDs are case-sensitive in DB store hashes; match your provider or proxy ID exactly."
                  onInput={(e: InputEvent) => {
                    setCreateTouched(true)
                    setCreateModel((e.currentTarget as HTMLInputElement).value)
                  }}
                />
              </div>
              <div class="globe-field">
                <TextField
                  label="Dimension (optional)"
                  value={createDimension()}
                  error={createDimensionError()}
                  validationState={createDimensionError() ? "invalid" : "valid"}
                  placeholder="Auto (e.g. 1024)"
                  onInput={(e: InputEvent) => {
                    const nextVal = (e.currentTarget as HTMLInputElement).value
                    setCreateTouched(true)
                    setCreateDimension(nextVal)
                    validateDimensionInput(nextVal)
                  }}
                />
              </div>
              <div class="globe-field">
                <span id={watcherLabelId} class="globe-label">
                  Watcher Mode
                </span>
                <Select
                  options={WATCHER_MODES}
                  current={WATCHER_MODES.find((w) => w.value === createWatcherMode())}
                  value={(item) => item.value}
                  label={(item) => item.label}
                  onSelect={(item) => {
                    if (!item) return
                    setCreateTouched(true)
                    setCreateWatcherMode(item.value)
                  }}
                  variant="secondary"
                  size="small"
                  triggerProps={{ "aria-labelledby": watcherLabelId }}
                />
              </div>
            </div>

            <Show when={createAutoSlicePreview()}>
              {(preview) => (
                <div class="globe-banner globe-banner--info" role="status">
                  <span>
                    Auto-slice ready: {preview().sliceableCount} selected folder
                    {preview().sliceableCount === 1 ? "" : "s"} will be copied locally from{" "}
                    <strong>{preview().sourceNames.join(", ")}</strong> with zero re-embedding.
                  </span>
                </div>
              )}
            </Show>

            <div
              style={{
                display: "flex",
                "flex-wrap": "wrap",
                "align-items": "center",
                "justify-content": "space-between",
                gap: "8px",
              }}
            >
              <Switch checked={createStartNow()} onChange={setCreateStartNow}>
                Start indexing immediately
              </Switch>
              <div style={{ display: "flex", gap: "6px" }}>
                <Button size="small" variant="ghost" onClick={() => setShowCreate(false)}>
                  Cancel
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  disabled={busyId() === "__create__" || Boolean(createDimensionError())}
                  onClick={handleCreateSubmit}
                >
                  {busyId() === "__create__" ? "Creating…" : "Create Database"}
                </Button>
              </div>
            </div>
          </div>
        </Show>

        {/* Merge Vector Databases Drawer (A + B -> C, keeping A & B intact) */}
        <Show when={showMerge()}>
          <div class="globe-panel">
            <h3 class="globe-panel-title">Merge Vector Databases (A + B → C)</h3>
            <p class="globe-panel-desc">
              Combine 2 or more databases with the same embedding model into a new database while keeping every original
              database intact and usable on its own.
            </p>
            <div class="globe-field">
              <TextField
                label="Merged Database Name"
                value={mergeName()}
                placeholder="e.g. Frontend + Backend Combined"
                onInput={(e: InputEvent) => setMergeName((e.currentTarget as HTMLInputElement).value)}
              />
            </div>

            <div class="globe-field">
              <span class="globe-label">Merge Mode</span>
              <div class="globe-mode-grid">
                <button
                  type="button"
                  aria-pressed={mergeMode() === "virtual"}
                  class={`globe-mode-option ${mergeMode() === "virtual" ? "globe-mode-option--active" : ""}`}
                  onClick={() => setMergeMode("virtual")}
                >
                  <span class="globe-mode-title">Virtual Merge (Recommended)</span>
                  <span class="globe-mode-sub">
                    0 extra disk. Searches across selected folder stores live; stays in sync as A or B changes.
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={mergeMode() === "physical"}
                  class={`globe-mode-option ${mergeMode() === "physical" ? "globe-mode-option--active" : ""}`}
                  onClick={() => setMergeMode("physical")}
                >
                  <span class="globe-mode-title">Physical Snapshot Copy</span>
                  <span class="globe-mode-sub">
                    Writes an independent combined LanceDB copy C on disk. Keeps A and B intact.
                  </span>
                </button>
              </div>
            </div>

            <div class="globe-field">
              <span class="globe-label">Select Databases to Merge ({mergeSelectedIds().length} selected)</span>
              <div class="globe-folder-list">
                <For each={databases()}>
                  {(db) => {
                    const checked = () => mergeSelectedIds().includes(db.id)
                    return (
                      <button
                        type="button"
                        aria-pressed={checked()}
                        class={`globe-folder-chip ${checked() ? "globe-folder-chip--selected" : ""}`}
                        disabled={db.inWorkspace === false && !checked()}
                        title={
                          db.inWorkspace === false
                            ? checked()
                              ? "External workspace database — click to remove from selection"
                              : "External workspace database — cannot be merged"
                            : `${db.name} (${db.provider}/${db.modelId || "default"})`
                        }
                        onClick={() => toggleMergeSource(db.id)}
                      >
                        {checked() ? "✓ " : ""}
                        {db.name} ({db.provider}/{db.modelId || "default"} · {db.chunkCount.toLocaleString()} chunks)
                      </button>
                    )
                  }}
                </For>
              </div>
            </div>

            <Show when={!mergeValidation().ok && mergeSelectedIds().length > 0}>
              <div class="globe-banner globe-banner--error" role="alert">
                {mergeValidation().reason}
              </div>
            </Show>

            <div style={{ display: "flex", "justify-content": "flex-end", gap: "6px" }}>
              <Button size="small" variant="ghost" onClick={() => setShowMerge(false)}>
                Cancel
              </Button>
              <Button
                size="small"
                variant="primary"
                disabled={!mergeValidation().ok || !mergeName().trim() || busyId() === "__merge__"}
                onClick={handleMergeSubmit}
              >
                {busyId() === "__merge__" ? "Merging…" : `Merge Selected (${mergeSelectedIds().length})`}
              </Button>
            </div>
          </div>
        </Show>

        {/* Filter bar */}
        <Show when={databases().length > 3}>
          <TextField
            label="Filter vector databases"
            hideLabel
            value={filterText()}
            placeholder="Filter databases by name, folder, or model…"
            onInput={(e: InputEvent) => setFilterText((e.currentTarget as HTMLInputElement).value)}
          />
        </Show>

        {/* Database cards */}
        <Show
          when={!loading() || databases().length > 0}
          fallback={<div class="globe-empty">Loading vector databases…</div>}
        >
          <Show
            when={filteredDatabases().length > 0}
            fallback={
              <Show
                when={databases().length > 0 && filterText().trim().length > 0}
                fallback={
                  <div class="globe-empty">
                    No vector databases found yet. Click <strong>+ Create DB</strong> above to create a single-folder,
                    multi-folder, or whole-workspace index.
                  </div>
                }
              >
                <div class="globe-empty globe-empty--filter">
                  <span>No vector databases match "{filterText().trim()}".</span>
                  <Button size="small" variant="secondary" onClick={() => setFilterText("")}>
                    Clear filter
                  </Button>
                </div>
              </Show>
            }
          >
            <div class="globe-card-list">
              <For each={filteredDatabases()}>
                {(db) => {
                  const active = () => isDatabaseActiveForTab(db, currentTabOverride())
                  const busy = () => busyId() === db.id
                  const external = () => db.inWorkspace === false
                  const badge = () => globeStatusPresentation(db)
                  const scopes = () => cardScopePills(db)
                  const badges = () => cardActivityBadges(db, { fleet: fleetJobs(), maintenance: maintenanceSnap() })
                  const pill = () => reclaimablePill(db)
                  const prof = () => profilePresentation(db)

                  return (
                    <div class={`globe-card ${active() ? "globe-card--active" : ""}`}>
                      <div class="globe-card-top">
                        <div class="globe-card-title-row">
                          <span class="globe-card-name">{db.name}</span>
                          <span class={`globe-badge globe-badge--${db.kind}`}>{kindLabelForDatabase(db)}</span>
                          <Show when={external()}>
                            <span class="globe-external-pill" title={`Outside current workspace: ${db.workspacePath}`}>
                              External workspace
                            </span>
                          </Show>
                          <Show when={active()}>
                            <span class="globe-badge globe-badge--active">Active in this tab</span>
                          </Show>
                        </div>
                        <div class="globe-card-status">
                          <span
                            class={`indexing-status-badge indexing-status-badge--${badge().tone}`}
                            title={badge().title}
                          >
                            {badge().label}
                          </span>
                          <Show when={badge().detail}>
                            {(detail) => <span class="globe-status-detail">{detail()}</span>}
                          </Show>
                        </div>
                      </div>

                      <div class="globe-scopes">
                        <For each={scopes()}>{(sub) => <span class="globe-scope-pill">{sub}</span>}</For>
                        <Show when={pill()}>
                          {(p) => (
                            <span class="globe-reclaimable-pill" title={p().title}>
                              {p().label}
                            </span>
                          )}
                        </Show>
                        <For each={badges()}>{(b) => <span class="globe-activity-pill">{b}</span>}</For>
                      </div>
                      <div class="globe-card-path" title={db.workspacePath}>
                        {db.workspacePath}
                      </div>

                      <div class="globe-meta">
                        <span class="globe-profile-text" title={prof().title}>
                          {prof().text}
                        </span>
                        <span>{db.chunkCount.toLocaleString()} chunks</span>
                        <span>{db.fileCount.toLocaleString()} files</span>
                        <span>{formatDiskBytes(db.diskBytes)}</span>
                        <Show when={db.watcherMode}>
                          <span>watcher: {db.watcherMode}</span>
                        </Show>
                      </div>

                      <Show when={db.status.state === "In Progress" && db.status.totalFiles > 0}>
                        <div
                          class="globe-progress"
                          role="progressbar"
                          aria-label={`Indexing progress for ${db.name}`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.min(100, Math.max(0, Math.round(db.status.percent)))}
                        >
                          <div
                            class="globe-progress-bar"
                            style={{ width: `${Math.min(100, Math.max(0, db.status.percent))}%` }}
                          />
                        </div>
                      </Show>

                      <GlobeCardActions
                        db={db}
                        active={active}
                        busy={busy}
                        confirmKey={confirmKey}
                        onRun={runAction}
                        onUse={useInCurrentTab}
                        onCancelConfirm={() => setConfirmKey(null)}
                      />
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
        </Show>

        <Show when={lancedbDirectory()}>
          <div class="globe-footer">LanceDB store directory: {lancedbDirectory()}</div>
        </Show>
      </div>
    </div>
  )
}

export default GlobeView
