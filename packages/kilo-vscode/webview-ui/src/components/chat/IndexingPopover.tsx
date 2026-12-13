import { For, Show, createEffect, createMemo, createSignal, type Component } from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import { IconButton } from "@kilocode/kilo-ui/icon-button"
import { Popover } from "@kilocode/kilo-ui/popover"
import { Tooltip } from "@kilocode/kilo-ui/tooltip"
import { normalizeIncludePaths } from "@kilocode/kilo-indexing/config"
import { useConfig } from "../../context/config"
import { formatIndexingLabel, indexingTone, useIndexing } from "../../context/indexing"
import { useLanguage } from "../../context/language"
import { useSession } from "../../context/session"
import { hasSessionIndexingOverride } from "../../context/session-indexing-state"
import type { IndexingProvider, IndexingWatcherMode, SessionIndexingOverride } from "../../types/messages"

interface IndexingPopoverProps {
  sessionID?: () => string | undefined
  onOpenSettings: () => void
}

const PROVIDERS: Array<{ value: IndexingProvider; label: string }> = [
  { value: "kilo", label: "Kilo" },
  { value: "openai", label: "OpenAI" },
  { value: "ollama", label: "Ollama (local)" },
  { value: "openai-compatible", label: "OpenAI-Compatible" },
  { value: "gemini", label: "Gemini" },
  { value: "mistral", label: "Mistral" },
  { value: "vercel-ai-gateway", label: "Vercel AI Gateway" },
  { value: "bedrock", label: "AWS Bedrock" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "voyage", label: "Voyage" },
]

function isRemoteSessionID(id: string | undefined): id is string {
  return Boolean(id && !id.startsWith("cloud:") && !/^(?:sidebar-)?pending:/.test(id))
}

function compact(next: SessionIndexingOverride): SessionIndexingOverride | null {
  const result: SessionIndexingOverride = {}
  if (next.provider) result.provider = next.provider
  if (next.model && next.model.trim()) result.model = next.model.trim()
  if (typeof next.dimension === "number" && Number.isInteger(next.dimension) && next.dimension > 0) {
    result.dimension = next.dimension
  }
  if (next.includePaths !== undefined && next.includePaths !== null) {
    result.includePaths = next.includePaths
  }
  if (next.watcherMode === "live" || next.watcherMode === "manual") {
    result.watcherMode = next.watcherMode
  }
  return Object.keys(result).length > 0 ? result : null
}

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, idx) => item === b[idx])
}

export const IndexingPopover: Component<IndexingPopoverProps> = (props) => {
  const indexing = useIndexing()
  const session = useSession()
  const { config, features } = useConfig()
  const language = useLanguage()

  const [open, setOpen] = createSignal(false)
  const [customPath, setCustomPath] = createSignal("")
  const [modelDraft, setModelDraft] = createSignal<string | undefined>(undefined)
  const [dimensionDraft, setDimensionDraft] = createSignal<string | undefined>(undefined)

  const sid = () => props.sessionID?.()
  const override = () => session.sessionIndexing(sid())
  const hasOverride = () => hasSessionIndexingOverride(override())
  const status = () => indexing.statusFor(sid())
  const tone = () => indexingTone(status())
  const label = () => formatIndexingLabel(status())

  const workspaceDefaultPaths = createMemo(() => normalizeIncludePaths(config().indexing?.includePaths) ?? [])
  const effectivePaths = createMemo(() => {
    const current = override()
    if (current?.includePaths !== undefined && current.includePaths !== null) {
      return current.includePaths
    }
    return workspaceDefaultPaths()
  })
  const isWholeWorkspace = () => effectivePaths().length === 0
  const extraPaths = createMemo(() => {
    const top = new Set(indexing.subfolders())
    return effectivePaths().filter((p) => !top.has(p))
  })

  const effectiveProvider = () => override()?.provider ?? undefined
  const effectiveModel = () => modelDraft() ?? override()?.model ?? ""
  const effectiveDimension = () =>
    dimensionDraft() ?? (override()?.dimension !== undefined && override()?.dimension !== null ? String(override()!.dimension) : "")
  const effectiveWatcherMode = () => override()?.watcherMode ?? undefined
  const workspaceWatcherMode = () => config().indexing?.watcherMode ?? "live"

  createEffect(() => {
    const id = sid()
    if (!features().indexing || !isRemoteSessionID(id)) return
    indexing.requestStatus(id)
  })

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    setModelDraft(undefined)
    setDimensionDraft(undefined)
    if (next) {
      indexing.refreshSubfolders()
      const id = sid()
      if (isRemoteSessionID(id)) indexing.requestStatus(id)
    }
  }

  const updateOverride = (patch: Partial<SessionIndexingOverride>) => {
    const merged: SessionIndexingOverride = { ...(override() ?? {}), ...patch }
    session.setSessionIndexing(compact(merged), sid())
  }

  const setScopePaths = (paths: string[]) => {
    const normalized = normalizeIncludePaths(paths) ?? []
    const defaultPaths = workspaceDefaultPaths()
    if (samePaths(normalized, defaultPaths)) {
      updateOverride({ includePaths: null })
      return
    }
    updateOverride({ includePaths: normalized })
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
    if (!trimmed) return
    const normalized = normalizeIncludePaths([trimmed])
    if (!normalized || normalized.length === 0) return
    setScopePaths([...effectivePaths(), ...normalized])
    setCustomPath("")
  }

  const commitModel = (value: string) => {
    setModelDraft(undefined)
    const trimmed = value.trim()
    updateOverride({ model: trimmed || null })
  }

  const commitDimension = (value: string) => {
    setDimensionDraft(undefined)
    const trimmed = value.trim()
    if (!trimmed) {
      updateOverride({ dimension: null })
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed <= 0) return
    updateOverride({ dimension: parsed })
  }

  const setWatcherMode = (mode: IndexingWatcherMode | null) => {
    updateOverride({ watcherMode: mode })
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
            <span class="indexing-popover-title">Codebase Indexing</span>
            <span class={`indexing-status-badge indexing-status-badge--${tone()}`}>{label()}</span>
          </div>

          <Show when={status().message}>
            <div class="indexing-popover-message">{status().message}</div>
          </Show>

          <div class="indexing-popover-section">
            <div class="indexing-popover-label-row">
              <span class="indexing-popover-label">Tab Scope</span>
              <button
                type="button"
                class={`indexing-popover-pill${isWholeWorkspace() ? " indexing-popover-pill--active" : ""}`}
                onClick={() => setScopePaths([])}
              >
                Whole Workspace
              </button>
            </div>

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

            <Show when={extraPaths().length > 0}>
              <div class="indexing-popover-chips">
                <For each={extraPaths()}>
                  {(pathItem) => (
                    <button
                      type="button"
                      class="indexing-popover-chip"
                      title="Remove path"
                      onClick={() => setScopePaths(effectivePaths().filter((item) => item !== pathItem))}
                    >
                      <span>{pathItem}</span>
                      <span>×</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <div class="indexing-popover-inline">
              <input
                type="text"
                class="indexing-popover-input"
                placeholder="Add subfolder (e.g. apps/web)"
                value={customPath()}
                onInput={(e) => setCustomPath(e.currentTarget.value)}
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
          </div>

          <div class="indexing-popover-section">
            <span class="indexing-popover-label">Embedding Model (Tab Override)</span>
            <select
              class="indexing-popover-select"
              value={effectiveProvider() ?? ""}
              onChange={(e) => {
                const value = e.currentTarget.value as IndexingProvider | ""
                updateOverride({
                  provider: value || null,
                  ...(value ? {} : { model: null, dimension: null }),
                })
              }}
            >
              <option value="">
                Workspace Default ({config().indexing?.provider ?? "kilo"}
                {config().indexing?.model ? ` / ${config().indexing?.model}` : ""})
              </option>
              <For each={PROVIDERS}>{(item) => <option value={item.value}>{item.label}</option>}</For>
            </select>

            <Show when={effectiveProvider() !== undefined || Boolean(override()?.model)}>
              <div class="indexing-popover-inline">
                <input
                  type="text"
                  class="indexing-popover-input"
                  placeholder="Model ID (e.g. text-embedding-3-small)"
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
                  placeholder="Dim"
                  title="Embedding vector dimension (optional)"
                  value={effectiveDimension()}
                  onInput={(e) => setDimensionDraft(e.currentTarget.value)}
                  onBlur={(e) => commitDimension(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      commitDimension(e.currentTarget.value)
                    }
                  }}
                />
              </div>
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
                  class={`indexing-popover-pill${effectiveWatcherMode() === undefined ? " indexing-popover-pill--active" : ""}`}
                  onClick={() => setWatcherMode(null)}
                >
                  Default ({workspaceWatcherMode()})
                </button>
                <button
                  type="button"
                  class={`indexing-popover-pill${effectiveWatcherMode() === "live" ? " indexing-popover-pill--active" : ""}`}
                  onClick={() => setWatcherMode("live")}
                >
                  Live
                </button>
                <button
                  type="button"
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
              <Button size="small" variant="secondary" onClick={() => indexing.rescan(sid())}>
                Re-scan now
              </Button>
              <Show when={hasOverride()}>
                <Button size="small" variant="ghost" onClick={() => session.setSessionIndexing(null, sid())}>
                  Reset
                </Button>
              </Show>
            </div>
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
      </Popover>
    </Tooltip>
  )
}
