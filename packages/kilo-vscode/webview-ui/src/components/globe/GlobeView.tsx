import { Component, For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import { Icon } from "@kilocode/kilo-ui/icon"
import { IconButton } from "@kilocode/kilo-ui/icon-button"
import { Select } from "@kilocode/kilo-ui/select"
import { Switch } from "@kilocode/kilo-ui/switch"
import { TextField } from "@kilocode/kilo-ui/text-field"
import { Tooltip } from "@kilocode/kilo-ui/tooltip"
import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import { useVSCode } from "../../context/vscode"
import { useSession } from "../../context/session"
import { useTabConfig } from "../../context/tab-config"
import { formatIndexingLabel, indexingTone, useIndexing } from "../../context/indexing"
import { COMPOSER } from "../../context/session-model-store"
import { compactIndexingOverride } from "../../context/tab-config-utils"
import type { ExtensionMessage, IndexingProvider, IndexingWatcherMode, VectorDatabaseEntry } from "../../types/messages"
import {
  buildOverrideForDatabase,
  findAutoSlicePreview,
  formatDiskBytes,
  isDatabaseActiveForTab,
  validateMergeSelection,
} from "./globe-helpers"
import "./globe.css"

export interface GlobeViewProps {
  onClose?: () => void
}

const PROVIDERS: Array<{ value: IndexingProvider; label: string }> = [
  { value: "openrouter", label: "OpenRouter" },
  { value: "kilo", label: "Kilo" },
  { value: "openai", label: "OpenAI" },
  { value: "ollama", label: "Ollama (local)" },
  { value: "openai-compatible", label: "OpenAI-Compatible" },
  { value: "gemini", label: "Gemini" },
  { value: "mistral", label: "Mistral" },
  { value: "vercel-ai-gateway", label: "Vercel AI Gateway" },
  { value: "bedrock", label: "AWS Bedrock" },
  { value: "voyage", label: "Voyage" },
]

const WATCHER_MODES: Array<{ value: IndexingWatcherMode; label: string }> = [
  { value: "live", label: "Live (auto-watch edits)" },
  { value: "manual", label: "Manual (re-scan on demand)" },
]

function isRemoteSessionID(id: string | undefined): id is string {
  return Boolean(id && id !== COMPOSER && !id.startsWith("cloud:") && !/^(?:sidebar-)?pending:/.test(id))
}

const GlobeView: Component<GlobeViewProps> = (props) => {
  const vscode = useVSCode()
  const session = useSession()
  const tabConfig = useTabConfig()
  const indexing = useIndexing()

  const [loading, setLoading] = createSignal(true)
  const [busyId, setBusyId] = createSignal<string | null>(null)
  const [databases, setDatabases] = createSignal<VectorDatabaseEntry[]>([])
  const [totalDiskBytes, setTotalDiskBytes] = createSignal(0)
  const [lancedbDirectory, setLancedbDirectory] = createSignal("")
  const [notice, setNotice] = createSignal<{ kind: "info" | "error"; text: string } | null>(null)
  const [confirmKey, setConfirmKey] = createSignal<string | null>(null)
  const [filterText, setFilterText] = createSignal("")

  // Create panel state
  const [showCreate, setShowCreate] = createSignal(false)
  const [createName, setCreateName] = createSignal("")
  const [createWholeWorkspace, setCreateWholeWorkspace] = createSignal(false)
  const [createPaths, setCreatePaths] = createSignal<string[]>([])
  const [customPath, setCustomPath] = createSignal("")
  const [createProvider, setCreateProvider] = createSignal<IndexingProvider>("openai-compatible")
  const [createModel, setCreateModel] = createSignal("")
  const [createDimension, setCreateDimension] = createSignal("")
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

  onMount(() => {
    seedCreateDefaults()
    indexing.refreshSubfolders(isRemoteSessionID(scopeId()) ? scopeId() : null)
    refresh()

    const unsubscribe = vscode.onMessage((msg: ExtensionMessage) => {
      if (msg.type !== "vectorDatabasesLoaded") return
      setLoading(false)
      setBusyId(null)
      setDatabases(msg.databases)
      setTotalDiskBytes(msg.totalDiskBytes)
      setLancedbDirectory(msg.lancedbDirectory)
      if (msg.error) setNotice({ kind: "error", text: msg.error })
      else if (msg.message) setNotice({ kind: "info", text: msg.message })
    })
    onCleanup(unsubscribe)
  })

  // Auto-poll while any database is actively indexing so progress bars update live.
  createEffect(() => {
    const anyRunning = databases().some((db) => db.running && db.status.state === "In Progress")
    if (!anyRunning) return
    const timer = setInterval(() => {
      vscode.postMessage({ type: "requestVectorDatabases" })
    }, 3000)
    onCleanup(() => clearInterval(timer))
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
    const normalized = normalizeIncludePaths([customPath()])
    if (!normalized || normalized.length === 0) return
    setCreateWholeWorkspace(false)
    setCreatePaths((prev) => Array.from(new Set([...prev, ...normalized])))
    setCustomPath("")
  }

  const handleCreateSubmit = () => {
    const paths = createWholeWorkspace() ? [] : (normalizeIncludePaths(createPaths()) ?? [])
    if (!createWholeWorkspace() && paths.length === 0) {
      setNotice({ kind: "error", text: "Select at least one folder or choose Whole Workspace." })
      return
    }
    const dimNum = Number(createDimension().trim())
    setBusyId("__create__")
    setNotice(null)
    vscode.postMessage({
      type: "createVectorDatabase",
      name: createName().trim() || undefined,
      includePaths: paths,
      provider: createProvider(),
      model: createModel().trim() || undefined,
      dimension: Number.isInteger(dimNum) && dimNum > 0 ? dimNum : undefined,
      watcherMode: createWatcherMode(),
      startNow: createStartNow(),
    })
    setCreateName("")
    setCreatePaths([])
    setCreateWholeWorkspace(false)
    setShowCreate(false)
  }

  const mergeValidation = createMemo(() => validateMergeSelection(databases(), mergeSelectedIds(), mergeMode()))

  const toggleMergeSource = (id: string) => {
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
    setBusyId("__merge__")
    setNotice(null)
    vscode.postMessage({
      type: "mergeVectorDatabases",
      name,
      sourceIds: mergeSelectedIds(),
      mode: mergeMode(),
    })
    setMergeName("")
    setMergeSelectedIds([])
    setShowMerge(false)
  }

  const runAction = (id: string, action: "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete") => {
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
    setBusyId(id)
    setNotice(null)
    vscode.postMessage({ type: "vectorDatabaseAction", id, action })
  }

  const useInCurrentTab = (db: VectorDatabaseEntry) => {
    const id = scopeId()
    const next = compactIndexingOverride(buildOverrideForDatabase(db, currentTabOverride()))
    session.setSessionIndexing(next, id)
    if (isRemoteSessionID(id)) {
      indexing.requestStatus(id)
    } else {
      indexing.requestStatus(undefined, next, id)
    }
    setNotice({
      kind: "info",
      text: `Active tab "${activeTabTitle()}" now uses "${db.name}".`,
    })
  }

  const kindLabel = (kind: VectorDatabaseEntry["kind"]) =>
    kind === "unit" ? "Folder DB" : kind === "virtual" ? "Virtual Merge" : "Physical Snapshot"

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
          <span class="globe-storage-pill">{formatDiskBytes(totalDiskBytes())}</span>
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
            <div class={`globe-banner globe-banner--${n().kind}`} role="status">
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

        {/* Create Vector Database Drawer */}
        <Show when={showCreate()}>
          <div class="globe-panel">
            <h3 class="globe-panel-title">Create Vector Database</h3>
            <p class="globe-panel-desc">
              Pick a single project folder, a custom combination of folders, or the whole workspace. Folder stores are
              shared automatically across tabs and collections using the same embedding model.
            </p>
            <div class="globe-field">
              <label class="globe-label">Database Name (optional)</label>
              <TextField
                value={createName()}
                placeholder="e.g. uniStem + Shared Libs"
                onInput={(e: InputEvent) => setCreateName((e.currentTarget as HTMLInputElement).value)}
              />
            </div>

            <div class="globe-field">
              <label class="globe-label">Folders to Include</label>
              <div class="globe-folder-list">
                <button
                  type="button"
                  class={`globe-folder-chip ${createWholeWorkspace() ? "globe-folder-chip--selected" : ""}`}
                  onClick={() => {
                    setCreateWholeWorkspace((v) => !v)
                    if (!createWholeWorkspace()) setCreatePaths([])
                  }}
                >
                  Whole Workspace (all folders)
                </button>
                <For each={indexing.subfolders()}>
                  {(folder) => {
                    const selected = () => !createWholeWorkspace() && createPaths().includes(folder)
                    return (
                      <button
                        type="button"
                        class={`globe-folder-chip ${selected() ? "globe-folder-chip--selected" : ""}`}
                        onClick={() => toggleCreatePath(folder)}
                      >
                        {selected() ? "✓ " : ""}
                        {folder}
                      </button>
                    )
                  }}
                </For>
                <For each={createPaths().filter((p) => !indexing.subfolders().includes(p))}>
                  {(extra) => (
                    <button
                      type="button"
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
                  value={customPath()}
                  placeholder="Add custom subfolder path (e.g. apps/web)"
                  onInput={(e: InputEvent) => setCustomPath((e.currentTarget as HTMLInputElement).value)}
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
                <label class="globe-label">Provider</label>
                <Select
                  options={PROVIDERS}
                  current={PROVIDERS.find((p) => p.value === createProvider())}
                  value={(item) => item.value}
                  label={(item) => item.label}
                  onSelect={(item) => {
                    if (!item) return
                    setCreateTouched(true)
                    setCreateProvider(item.value)
                  }}
                  variant="secondary"
                  size="small"
                />
              </div>
              <div class="globe-field">
                <label class="globe-label">Embedding Model</label>
                <TextField
                  value={createModel()}
                  placeholder="e.g. Qwen/Qwen3-Embedding-8B"
                  onInput={(e: InputEvent) => {
                    setCreateTouched(true)
                    setCreateModel((e.currentTarget as HTMLInputElement).value)
                  }}
                />
              </div>
              <div class="globe-field">
                <label class="globe-label">Dimension (optional)</label>
                <TextField
                  value={createDimension()}
                  placeholder="Auto (e.g. 1024)"
                  onInput={(e: InputEvent) => {
                    setCreateTouched(true)
                    setCreateDimension((e.currentTarget as HTMLInputElement).value)
                  }}
                />
              </div>
              <div class="globe-field">
                <label class="globe-label">Watcher Mode</label>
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
                  disabled={busyId() === "__create__"}
                  onClick={handleCreateSubmit}
                >
                  Create Database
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
              <label class="globe-label">Merged Database Name</label>
              <TextField
                value={mergeName()}
                placeholder="e.g. Frontend + Backend Combined"
                onInput={(e: InputEvent) => setMergeName((e.currentTarget as HTMLInputElement).value)}
              />
            </div>

            <div class="globe-field">
              <label class="globe-label">Merge Mode</label>
              <div class="globe-mode-grid">
                <button
                  type="button"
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
              <label class="globe-label">Select Databases to Merge ({mergeSelectedIds().length} selected)</label>
              <div class="globe-folder-list">
                <For each={databases()}>
                  {(db) => {
                    const checked = () => mergeSelectedIds().includes(db.id)
                    return (
                      <button
                        type="button"
                        class={`globe-folder-chip ${checked() ? "globe-folder-chip--selected" : ""}`}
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
              <div class="globe-banner globe-banner--error">{mergeValidation().reason}</div>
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
              <div class="globe-empty">
                No vector databases found yet. Click <strong>+ Create DB</strong> above to create a single-folder,
                multi-folder, or whole-workspace index.
              </div>
            }
          >
            <div class="globe-card-list">
              <For each={filteredDatabases()}>
                {(db) => {
                  const active = () => isDatabaseActiveForTab(db, currentTabOverride())
                  const busy = () => busyId() === db.id
                  const tone = () => indexingTone(db.status)
                  const label = () => formatIndexingLabel(db.status)
                  const clearConfirming = () => confirmKey() === `${db.id}:clear`
                  const deleteConfirming = () => confirmKey() === `${db.id}:delete`

                  return (
                    <div class={`globe-card ${active() ? "globe-card--active" : ""}`}>
                      <div class="globe-card-top">
                        <div class="globe-card-title-row">
                          <span class="globe-card-name">{db.name}</span>
                          <span class={`globe-badge globe-badge--${db.kind}`}>{kindLabel(db.kind)}</span>
                          <Show when={active()}>
                            <span class="globe-badge globe-badge--active">Active in this tab</span>
                          </Show>
                        </div>
                        <span class={`indexing-status-badge indexing-status-badge--${tone()}`}>{label()}</span>
                      </div>

                      <div class="globe-scopes">
                        <Show
                          when={db.includePaths.length > 0}
                          fallback={<span class="globe-scope-pill">Whole Workspace</span>}
                        >
                          <For each={db.includePaths}>{(sub) => <span class="globe-scope-pill">{sub}</span>}</For>
                        </Show>
                      </div>

                      <div class="globe-meta">
                        <span>
                          {db.provider} / {db.modelId || "default"}
                          {db.dimension > 0 ? ` (${db.dimension}d)` : ""}
                        </span>
                        <span>{db.chunkCount.toLocaleString()} chunks</span>
                        <span>{db.fileCount.toLocaleString()} files</span>
                        <span>{formatDiskBytes(db.diskBytes)}</span>
                        <Show when={db.watcherMode}>
                          <span>watcher: {db.watcherMode}</span>
                        </Show>
                      </div>

                      <Show when={db.status.state === "In Progress" && db.status.totalFiles > 0}>
                        <div class="globe-progress">
                          <div
                            class="globe-progress-bar"
                            style={{ width: `${Math.min(100, Math.max(0, db.status.percent))}%` }}
                          />
                        </div>
                      </Show>

                      <div class="globe-card-actions">
                        <Button
                          size="small"
                          variant={active() ? "secondary" : "primary"}
                          disabled={busy()}
                          onClick={() => useInCurrentTab(db)}
                        >
                          {active() ? "Active in This Tab" : "Use in This Tab"}
                        </Button>

                        <Show when={db.kind !== "physical"}>
                          <Show
                            when={db.running}
                            fallback={
                              <Button
                                size="small"
                                variant="secondary"
                                disabled={busy()}
                                onClick={() => runAction(db.id, "start")}
                              >
                                Start
                              </Button>
                            }
                          >
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={busy()}
                              onClick={() => runAction(db.id, "pause")}
                            >
                              Pause
                            </Button>
                          </Show>

                          <Button
                            size="small"
                            variant="ghost"
                            disabled={busy()}
                            onClick={() => runAction(db.id, "rescan")}
                          >
                            Re-scan
                          </Button>
                        </Show>

                        <Tooltip value="Vacuum old LanceDB versions & reclaim disk space" placement="top">
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={busy() || db.diskBytes === 0}
                            onClick={() => runAction(db.id, "compact")}
                          >
                            Compact
                          </Button>
                        </Tooltip>

                        <Tooltip
                          value="Remove deleted files, lockfiles, and ignored paths, then compact"
                          placement="top"
                        >
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={busy() || db.chunkCount === 0}
                            onClick={() => runAction(db.id, "prune")}
                          >
                            Prune
                          </Button>
                        </Tooltip>

                        <Show when={db.kind !== "physical"}>
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={busy() || db.diskBytes === 0}
                            onClick={() => runAction(db.id, "clear")}
                          >
                            {clearConfirming() ? "Confirm Clear?" : "Clear"}
                          </Button>
                        </Show>

                        <Button
                          size="small"
                          variant="ghost"
                          disabled={busy()}
                          onClick={() => runAction(db.id, "delete")}
                        >
                          {deleteConfirming()
                            ? db.kind === "virtual"
                              ? "Confirm Remove?"
                              : "Confirm Delete?"
                            : "Delete"}
                        </Button>
                      </div>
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
