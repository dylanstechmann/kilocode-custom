import { For, Show, createEffect, createMemo, createSignal, type Component } from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import { IconButton } from "@kilocode/kilo-ui/icon-button"
import { Popover } from "@kilocode/kilo-ui/popover"
import { Switch } from "@kilocode/kilo-ui/switch"
import { Tooltip } from "@kilocode/kilo-ui/tooltip"
import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import { useConfig } from "../../context/config"
import { useTabConfig } from "../../context/tab-config"
import { formatIndexingLabel, indexingTone, useIndexing } from "../../context/indexing"
import { useKiloEmbeddingModels } from "../../context/kilo-embedding-models"
import { useLanguage } from "../../context/language"
import { useProvider } from "../../context/provider"
import { useServer } from "../../context/server"
import { useSession } from "../../context/session"
import { useVSCode } from "../../context/vscode"
import { COMPOSER } from "../../context/session-model-store"
import { hasSessionIndexingOverride } from "../../context/session-indexing-state"
import { indexingProfileMismatch, inheritDefaultIndexingProfilePatch } from "../../context/tab-config-utils"
import type {
  IndexingProvider,
  IndexingStatus,
  IndexingWatcherMode,
  SessionIndexingOverride,
} from "../../types/messages"
import { KILO_PROVIDER_ID } from "../../../../src/shared/provider-model"
import {
  INDEXING_PROVIDERS,
  commitTabIndexingOverride,
  defaultKiloEmbeddingModel,
  isRemoteIndexingSessionID,
  kiloEmbeddingModelOptions,
  resolveKnownKiloEmbeddingModel,
} from "../settings/indexing-providers"

interface IndexingPopoverProps {
  sessionID?: () => string | undefined
  onOpenSettings: () => void
}

const DISABLED_STATUS: IndexingStatus = {
  state: "Disabled",
  message: "Indexing disabled for this tab.",
  processedFiles: 0,
  totalFiles: 0,
  percent: 0,
}

const isRemoteSessionID = isRemoteIndexingSessionID

export const IndexingPopover: Component<IndexingPopoverProps> = (props) => {
  const indexing = useIndexing()
  const session = useSession()
  const { config, features } = useConfig()
  const tabConfig = useTabConfig()
  const embeds = useKiloEmbeddingModels()
  const language = useLanguage()
  const provider = useProvider()
  const server = useServer()
  const vscode = useVSCode()

  const [open, setOpen] = createSignal(false)
  const [customPath, setCustomPath] = createSignal("")
  const [customPathError, setCustomPathError] = createSignal<string | undefined>(undefined)
  const [scopeGuardError, setScopeGuardError] = createSignal<string | undefined>(undefined)
  const [modelDraft, setModelDraft] = createSignal<string | undefined>(undefined)
  const [dimensionDraft, setDimensionDraft] = createSignal<string | undefined>(undefined)
  const [dimensionError, setDimensionError] = createSignal<string | undefined>(undefined)

  const sid = () => props.sessionID?.() ?? tabConfig?.tabId() ?? COMPOSER
  const override = () => session.sessionIndexing(sid())
  const hasOverride = () => hasSessionIndexingOverride(override())
  const tabEnabled = () => override()?.enabled === true
  const status = (): IndexingStatus => (tabEnabled() ? indexing.statusFor(sid()) : DISABLED_STATUS)
  const tone = () => indexingTone(status())
  const label = () => formatIndexingLabel(status())

  const baseIndexing = () => tabConfig?.importedBaseConfig().indexing ?? config().indexing
  const profileMismatch = createMemo(() => indexingProfileMismatch(baseIndexing() ?? {}, override()))
  const workspaceDefaultPaths = createMemo(() => normalizeIncludePaths(baseIndexing()?.includePaths) ?? [])
  const explicitWholeWorkspace = createMemo(
    () => Array.isArray(override()?.includePaths) && override()!.includePaths!.length === 0,
  )
  const effectivePaths = createMemo(() => {
    const current = override()
    if (current?.includePaths !== undefined && current.includePaths !== null) {
      return current.includePaths
    }
    return workspaceDefaultPaths()
  })
  const extraPaths = createMemo(() => {
    const top = new Set(indexing.subfolders())
    return effectivePaths().filter((p) => !top.has(p))
  })
  const needsFolderBeforeEnable = createMemo(
    () =>
      (!indexing.subfoldersLoaded() || indexing.subfolders().length > 0) &&
      effectivePaths().length === 0 &&
      !explicitWholeWorkspace(),
  )

  const kiloAvailable = () => !!server.profileData() || provider.authStates()[KILO_PROVIDER_ID] !== undefined
  const kiloDefault = () => defaultKiloEmbeddingModel(embeds.catalog())
  const kiloModels = createMemo(() => kiloEmbeddingModelOptions(embeds.catalog()))
  const knownKiloModel = (model: string | null | undefined) => resolveKnownKiloEmbeddingModel(embeds.catalog(), model)
  const availableProviders = createMemo(() =>
    INDEXING_PROVIDERS.filter(
      (item) => item.value !== "kilo" || kiloAvailable() || override()?.provider === "kilo",
    ),
  )

  const effectiveProvider = () => override()?.provider ?? undefined
  const resolvedProvider = () => override()?.provider ?? baseIndexing()?.provider ?? (kiloAvailable() ? "kilo" : undefined)
  const effectiveModel = () => modelDraft() ?? override()?.model ?? ""
  const effectiveKiloModel = () => knownKiloModel(override()?.model ?? baseIndexing()?.model) ?? kiloDefault()
  const effectiveDimension = () =>
    dimensionDraft() ??
    (override()?.dimension !== undefined && override()?.dimension !== null ? String(override()!.dimension) : "")
  const effectiveWatcherMode = () => override()?.watcherMode ?? undefined
  const workspaceWatcherMode = () => baseIndexing()?.watcherMode ?? "live"

  let skipNextDraftStatusEffect = false

  createEffect(() => {
    const id = sid()
    const current = override()
    if (!features().indexing || current?.enabled !== true) return
    if (isRemoteSessionID(id)) {
      indexing.requestStatus(id)
    } else {
      if (skipNextDraftStatusEffect) {
        skipNextDraftStatusEffect = false
        return
      }
      indexing.requestStatus(undefined, current, id)
    }
  })

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    setModelDraft(undefined)
    setDimensionDraft(undefined)
    setDimensionError(undefined)
    setCustomPathError(undefined)
    setScopeGuardError(undefined)
    if (next) {
      const id = sid()
      indexing.refreshSubfolders(isRemoteSessionID(id) ? id : null)
      const current = override()
      if (current?.enabled === true) {
        if (isRemoteSessionID(id)) indexing.requestStatus(id)
        else indexing.requestStatus(undefined, current, id)
      }
    }
  }

  const updateOverride = (patch: Partial<SessionIndexingOverride>) =>
    commitTabIndexingOverride({
      id: sid(),
      current: override(),
      patch,
      onBeforeDraftRescan: () => {
        skipNextDraftStatusEffect = true
      },
      setSessionIndexing: (next, id) => session.setSessionIndexing(next, id),
      rescan: (s, o, d) => indexing.rescan(s, o, d),
      requestStatus: (s, o, d) => indexing.requestStatus(s, o, d),
    })

  const toggleEnabled = (nextEnabled: boolean) => {
    if (nextEnabled && needsFolderBeforeEnable()) {
      if (!indexing.subfoldersLoaded()) {
        const id = sid()
        indexing.refreshSubfolders(isRemoteSessionID(id) ? id : null)
        setScopeGuardError("Loading workspace subfolders… select a folder (or click Whole Workspace) first.")
        return
      }
      setScopeGuardError("Select at least one subfolder below (or click Whole Workspace) first.")
      return
    }
    setScopeGuardError(undefined)
    updateOverride({ enabled: nextEnabled })
  }

  const setScopePaths = (paths: string[]) => {
    const normalized = normalizeIncludePaths(paths) ?? []
    setScopeGuardError(undefined)
    if (normalized.length === 0 && indexing.subfolders().length > 0) {
      // Unchecking the last folder disables indexing instead of accidentally indexing all of /workspace.
      updateOverride({ enabled: false, includePaths: null })
      return
    }
    updateOverride({ includePaths: normalized })
  }

  const selectWholeWorkspace = () => {
    setScopeGuardError(undefined)
    updateOverride({ includePaths: [] })
  }

  const toggleSubfolder = (folder: string) => {
    const current = effectivePaths()
    if (current.includes(folder)) {
      setScopePaths(current.filter((item) => item !== folder))
      return
    }
    setScopePaths([...current, folder])
  }

  const addCustomPath = () => {
    const trimmed = customPath().trim()
    if (!trimmed) {
      setCustomPathError(undefined)
      return
    }
    const normalized = normalizeIncludePaths([trimmed])
    if (!normalized || normalized.length === 0) {
      setCustomPathError('Enter a workspace-relative path without ".." or leading "/".')
      return
    }
    setCustomPathError(undefined)
    setScopePaths([...effectivePaths(), ...normalized])
    setCustomPath("")
  }

  const commitModel = (value: string) => {
    setModelDraft(undefined)
    const trimmed = value.trim()
    updateOverride({ model: trimmed || null })
  }

  const commitDimension = (value: string) => {
    const trimmed = value.trim()
    if (!trimmed) {
      setDimensionDraft(undefined)
      setDimensionError(undefined)
      updateOverride({ dimension: null })
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed <= 0) {
      setDimensionError("Dimension must be a positive whole number.")
      return
    }
    setDimensionDraft(undefined)
    setDimensionError(undefined)
    updateOverride({ dimension: parsed })
  }

  const switchToDefaultProfile = () => {
    setModelDraft(undefined)
    setDimensionDraft(undefined)
    setDimensionError(undefined)
    updateOverride(inheritDefaultIndexingProfilePatch())
  }

  const setWatcherMode = (mode: IndexingWatcherMode | undefined) => {
    updateOverride({ watcherMode: mode })
  }

  const triggerRescan = () => {
    const id = sid()
    const current = override()
    if (!tabEnabled()) return
    if (isRemoteSessionID(id)) indexing.rescan(id)
    else if (current) indexing.rescan(undefined, current, id)
  }

  const tooltipText = () => {
    const parts = [status().message || label()]
    if (effectivePaths().length > 0) {
      parts.push(`Scope: ${effectivePaths().join(", ")}`)
    }
    if (override()?.provider || override()?.model) {
      parts.push(`Model: ${[override()?.provider, override()?.model].filter(Boolean).join(" / ")}`)
    }
    return parts.join(" · ")
  }

  return (
    <Tooltip value={tooltipText()} placement="top" openDelay={0} inactive={open()}>
      <Popover
        placement="top-end"
        open={open()}
        onOpenChange={handleOpenChange}
        modal={false}
        class="indexing-popover"
        contentLabel={language.t("prompt.action.indexing")}
        triggerAs={IconButton}
        triggerProps={{
          type: "button",
          icon: "database",
          variant: "ghost",
          size: "small",
          "aria-label": language.t("prompt.action.indexing"),
          class: `prompt-indexing-button prompt-indexing-button--${tone()}${hasOverride() ? " prompt-indexing-button--scoped" : ""}`,
        }}
      >
        <div class="indexing-popover-body">
          <div class="indexing-popover-header">
            <span class="indexing-popover-title">Tab Indexing</span>
            <span class={`indexing-status-badge indexing-status-badge--${tone()}`}>{label()}</span>
          </div>

          <Show when={status().message}>
            <div class="indexing-popover-message">{status().message}</div>
          </Show>

          <Show when={profileMismatch()}>
            {(mismatch) => (
              <div class="indexing-popover-warning" role="alert">
                <span>
                  This tab uses <strong>{mismatch().tab}</strong> instead of your default{" "}
                  <strong>{mismatch().base}</strong>. Folders won't share stores with other tabs.
                </span>
                <Button size="small" variant="secondary" onClick={switchToDefaultProfile}>
                  Use default profile
                </Button>
              </div>
            )}
          </Show>

          <div class="indexing-popover-section">
            <div class="indexing-popover-label-row">
              <span class="indexing-popover-label">Enable for this tab</span>
              <Switch checked={tabEnabled()} onChange={toggleEnabled} hideLabel>
                Enable indexing for this tab
              </Switch>
            </div>
            <Show when={scopeGuardError()}>
              {(err) => (
                <div class="indexing-popover-warning" role="alert">
                  {err()}
                </div>
              )}
            </Show>
          </div>

          <div class="indexing-popover-section">
            <div class="indexing-popover-label-row">
              <span class="indexing-popover-label">Tab Scope</span>
              <button
                type="button"
                aria-pressed={explicitWholeWorkspace()}
                class={`indexing-popover-pill${explicitWholeWorkspace() ? " indexing-popover-pill--active" : ""}`}
                onClick={selectWholeWorkspace}
              >
                Whole Workspace
              </button>
            </div>

            <Show
              when={indexing.subfoldersLoaded()}
              fallback={<div class="indexing-popover-hint">Loading workspace subfolders…</div>}
            >
              <Show
                when={indexing.subfolders().length > 0}
                fallback={<div class="indexing-popover-hint">No top-level subfolders found.</div>}
              >
                <div class="indexing-popover-folder-list">
                  <For each={indexing.subfolders()}>
                    {(folder) => {
                      const checked = () => effectivePaths().includes(folder)
                      return (
                        <label class="indexing-popover-folder-item">
                          <input type="checkbox" checked={checked()} onChange={() => toggleSubfolder(folder)} />
                          <span>{folder}</span>
                        </label>
                      )
                    }}
                  </For>
                </div>
              </Show>
            </Show>

            <Show when={extraPaths().length > 0}>
              <div class="indexing-popover-chips">
                <For each={extraPaths()}>
                  {(pathItem) => (
                    <button
                      type="button"
                      class="indexing-popover-chip"
                      title="Remove path"
                      aria-label={`Remove subfolder ${pathItem}`}
                      onClick={() => setScopePaths(effectivePaths().filter((item) => item !== pathItem))}
                    >
                      <span>{pathItem}</span>
                      <span aria-hidden="true">×</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <div class="indexing-popover-inline">
              <input
                type="text"
                class="indexing-popover-input"
                aria-label="Add custom subfolder path"
                placeholder="Add subfolder (e.g. apps/web)"
                value={customPath()}
                onInput={(e) => {
                  setCustomPath(e.currentTarget.value)
                  setCustomPathError(undefined)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    addCustomPath()
                  }
                }}
              />
              <Button size="small" variant="secondary" onClick={addCustomPath} disabled={!customPath().trim()}>
                Add
              </Button>
            </div>
            <Show when={customPathError()}>
              {(err) => (
                <div class="indexing-popover-warning" role="alert">
                  {err()}
                </div>
              )}
            </Show>
          </div>

          <div class="indexing-popover-section">
            <span class="indexing-popover-label">Embedding Model (Tab Override)</span>
            <select
              class="indexing-popover-select"
              aria-label="Embedding provider override"
              value={effectiveProvider() ?? ""}
              onChange={(e) => {
                const value = e.currentTarget.value as IndexingProvider | ""
                setModelDraft(undefined)
                setDimensionDraft(undefined)
                setDimensionError(undefined)
                if (!value) {
                  updateOverride({ provider: undefined, model: undefined, dimension: undefined })
                  return
                }
                if (value === "kilo") {
                  updateOverride({
                    provider: "kilo",
                    model: knownKiloModel(override()?.model) ?? (kiloDefault() || null),
                    dimension: null,
                  })
                  return
                }
                if (value === baseIndexing()?.provider) {
                  updateOverride({ provider: value, model: undefined, dimension: undefined })
                  return
                }
                updateOverride({ provider: value, model: null, dimension: null })
              }}
            >
              <option value="">
                Imported Default ({baseIndexing()?.provider ?? "kilo"}
                {baseIndexing()?.model ? ` / ${baseIndexing()?.model}` : ""})
              </option>
              <For each={availableProviders()}>{(item) => <option value={item.value}>{item.label}</option>}</For>
            </select>

            <Show
              when={resolvedProvider() === "kilo" && (effectiveProvider() === "kilo" || Boolean(override()?.model))}
            >
              <Show when={kiloModels().length > 0}>
                <select
                  class="indexing-popover-select"
                  aria-label="Kilo embedding model preset"
                  value={effectiveKiloModel()}
                  onChange={(e) => {
                    const value = e.currentTarget.value
                    updateOverride({
                      provider: "kilo",
                      model: value || kiloDefault() || null,
                      dimension: null,
                    })
                  }}
                >
                  <For each={kiloModels()}>{(model) => <option value={model.value}>{model.label}</option>}</For>
                </select>
              </Show>
            </Show>

            <Show
              when={
                resolvedProvider() !== "kilo" &&
                (effectiveProvider() !== undefined || Boolean(override()?.model) || override()?.dimension !== undefined)
              }
            >
              <div class="indexing-popover-inline">
                <input
                  type="text"
                  class="indexing-popover-input"
                  aria-label="Embedding model ID"
                  placeholder="Model ID (e.g. qwen/qwen3-embedding-8b)"
                  value={effectiveModel()}
                  onInput={(e) => setModelDraft(e.currentTarget.value)}
                  onBlur={(e) => commitModel(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      commitModel(e.currentTarget.value)
                    }
                  }}
                />
                <input
                  type="number"
                  min="1"
                  step="1"
                  class="indexing-popover-input indexing-popover-input--dim"
                  aria-label="Embedding vector dimension"
                  placeholder="Dim"
                  title="Embedding vector dimension (optional)"
                  value={effectiveDimension()}
                  onInput={(e) => {
                    setDimensionDraft(e.currentTarget.value)
                    setDimensionError(undefined)
                  }}
                  onBlur={(e) => commitDimension(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      commitDimension(e.currentTarget.value)
                    }
                  }}
                />
              </div>
              <Show when={dimensionError()}>
                {(err) => (
                  <div class="indexing-popover-warning" role="alert">
                    {err()}
                  </div>
                )}
              </Show>
            </Show>

            <div class="indexing-popover-hint">
              Stores are shared automatically across tabs using the same folder and embedding model.
            </div>
          </div>

          <div class="indexing-popover-section">
            <div class="indexing-popover-label-row">
              <span class="indexing-popover-label">Watcher Mode</span>
              <div class="indexing-popover-segmented">
                <button
                  type="button"
                  aria-pressed={effectiveWatcherMode() === undefined}
                  class={`indexing-popover-pill${effectiveWatcherMode() === undefined ? " indexing-popover-pill--active" : ""}`}
                  onClick={() => setWatcherMode(undefined)}
                >
                  Default ({workspaceWatcherMode()})
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveWatcherMode() === "live"}
                  class={`indexing-popover-pill${effectiveWatcherMode() === "live" ? " indexing-popover-pill--active" : ""}`}
                  onClick={() => setWatcherMode("live")}
                >
                  Live
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveWatcherMode() === "manual"}
                  class={`indexing-popover-pill${effectiveWatcherMode() === "manual" ? " indexing-popover-pill--active" : ""}`}
                  onClick={() => setWatcherMode("manual")}
                >
                  Manual
                </button>
              </div>
            </div>
          </div>

          <div class="indexing-popover-footer">
            <div class="indexing-popover-footer-left">
              <Button size="small" variant="secondary" onClick={triggerRescan} disabled={!tabEnabled()}>
                Re-scan now
              </Button>
              <Show when={hasOverride()}>
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => {
                    const id = sid()
                    setScopeGuardError(undefined)
                    session.setSessionIndexing(null, id)
                    if (!isRemoteSessionID(id)) {
                      indexing.requestStatus(undefined, null, id)
                    }
                  }}
                >
                  Reset
                </Button>
              </Show>
            </div>
            <div class="indexing-popover-footer-right">
              <Button
                size="small"
                variant="ghost"
                onClick={() => {
                  setOpen(false)
                  vscode.postMessage({ type: "openGlobePanel" })
                }}
              >
                Globe (All DBs)
              </Button>
              <Button
                size="small"
                variant="ghost"
                onClick={() => {
                  setOpen(false)
                  props.onOpenSettings()
                }}
              >
                Settings…
              </Button>
            </div>
          </div>
        </div>
      </Popover>
    </Tooltip>
  )
}
