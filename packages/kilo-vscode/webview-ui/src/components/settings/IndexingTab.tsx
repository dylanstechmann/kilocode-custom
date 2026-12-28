import { Component, For, Show, createEffect, createMemo, createSignal, on, onMount } from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import { Card } from "@kilocode/kilo-ui/card"
import { Collapsible } from "@kilocode/kilo-ui/collapsible"
import {
  DEFAULT_VECTOR_STORE,
  isFileExtension,
  normalizeIncludePaths,
  parseFileExtensions,
} from "@kilocode/kilo-indexing/config"
import { Select } from "@kilocode/kilo-ui/select"
import { Switch } from "@kilocode/kilo-ui/switch"
import { TextField } from "@kilocode/kilo-ui/text-field"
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
  IndexingConfig,
  IndexingProvider as ProviderId,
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
} from "./indexing-providers"
import SettingsRow from "./SettingsRow"

const REDACTED_SECRET = "••••••••"

type Option = { value: string; label: string }
type TuningKey =
  | "searchMinScore"
  | "searchMaxResults"
  | "embeddingBatchSize"
  | "scannerBatchConcurrency"
  | "scannerMaxBatchRetries"
  | "watcherDebounceMs"

const DISABLED_STATUS: IndexingStatus = {
  state: "Disabled",
  message: "Indexing disabled for this tab.",
  processedFiles: 0,
  totalFiles: 0,
  percent: 0,
}

const stores: Option[] = [
  { value: "lancedb", label: "LanceDB (default)" },
  { value: "qdrant", label: "Qdrant" },
]

const watcherModes: Array<{ value: IndexingWatcherMode; label: string }> = [
  { value: "live", label: "Live (watch file edits)" },
  { value: "manual", label: "Manual (re-scan on demand)" },
]

const tuning: Array<{
  key: TuningKey
  titleKey: string
  descriptionKey: string
  placeholder: string
  min?: number
  max?: number
}> = [
  {
    key: "searchMinScore",
    titleKey: "settings.indexing.searchMinScore.title",
    descriptionKey: "settings.indexing.searchMinScore.description",
    placeholder: "0.35",
    min: 0,
    max: 1,
  },
  {
    key: "searchMaxResults",
    titleKey: "settings.indexing.searchMaxResults.title",
    descriptionKey: "settings.indexing.searchMaxResults.description",
    placeholder: "30",
    min: 1,
  },
  {
    key: "embeddingBatchSize",
    titleKey: "settings.indexing.embeddingBatchSize.title",
    descriptionKey: "settings.indexing.embeddingBatchSize.description",
    placeholder: "150",
    min: 1,
  },
  {
    key: "scannerBatchConcurrency",
    titleKey: "settings.indexing.scannerBatchConcurrency.title",
    descriptionKey: "settings.indexing.scannerBatchConcurrency.description",
    placeholder: "20",
    min: 1,
    max: 32,
  },
  {
    key: "scannerMaxBatchRetries",
    titleKey: "settings.indexing.scannerMaxBatchRetries.title",
    descriptionKey: "settings.indexing.scannerMaxBatchRetries.description",
    placeholder: "5",
    min: 0,
  },
  {
    key: "watcherDebounceMs",
    titleKey: "settings.indexing.watcherDebounceMs.title",
    descriptionKey: "settings.indexing.watcherDebounceMs.description",
    placeholder: "5000",
    min: 250,
    max: 60000,
  },
]

const isRemoteSessionID = isRemoteIndexingSessionID

function sharedCredentialFields(
  provider: ProviderId | undefined,
): Array<{ key: string; label: string; placeholder: string }> {
  if (provider === "kilo") return []
  if (provider === "openai") return [{ key: "apiKey", label: "API Key", placeholder: "sk-..." }]
  if (provider === "ollama") return []
  if (provider === "openai-compatible") {
    return [{ key: "apiKey", label: "API Key (optional)", placeholder: "sk-..." }]
  }
  if (provider === "gemini") return [{ key: "apiKey", label: "API Key", placeholder: "AI..." }]
  if (provider === "mistral") return [{ key: "apiKey", label: "API Key", placeholder: "..." }]
  if (provider === "vercel-ai-gateway") return [{ key: "apiKey", label: "API Key", placeholder: "..." }]
  if (provider === "bedrock") {
    return [
      { key: "region", label: "AWS Region", placeholder: "us-east-1" },
      { key: "profile", label: "AWS Profile", placeholder: "default" },
    ]
  }
  if (provider === "openrouter") {
    return [{ key: "apiKey", label: "API Key", placeholder: "sk-or-..." }]
  }
  if (provider === "voyage") return [{ key: "apiKey", label: "API Key", placeholder: "pa-..." }]
  return []
}

function formatNumberRangeError(
  trimmed: string,
  options?: { integer?: boolean; min?: number; max?: number },
): { num?: number; error?: string } {
  const num = Number(trimmed)
  const rangeHint =
    options?.min !== undefined && options?.max !== undefined
      ? `between ${options.min} and ${options.max}`
      : options?.min !== undefined
        ? `>= ${options.min}`
        : "valid"
  if (!Number.isFinite(num)) return { error: `Enter a valid number (${rangeHint}).` }
  if (options?.integer && !Number.isInteger(num)) return { error: `Enter a whole number (${rangeHint}).` }
  if ((options?.min !== undefined && num < options.min) || (options?.max !== undefined && num > options.max)) {
    return { error: `Value must be ${rangeHint}.` }
  }
  return { num }
}

function resolveDimensionDisplay(
  draft: string | undefined,
  staleKilo: boolean,
  effective: number | undefined,
): string {
  if (draft !== undefined) return draft
  if (staleKilo || effective === undefined) return ""
  return String(effective)
}

const IndexingTab: Component = () => {
  const { settings, updateSetting } = useConfig()
  const tabConfig = useTabConfig()
  const indexing = useIndexing()
  const session = useSession()
  const embeds = useKiloEmbeddingModels()
  const language = useLanguage()
  const provider = useProvider()
  const server = useServer()
  const vscode = useVSCode()

  const [customPath, setCustomPath] = createSignal("")
  const [customPathError, setCustomPathError] = createSignal<string | undefined>(undefined)
  const [scopeGuardError, setScopeGuardError] = createSignal<string | undefined>(undefined)
  const [modelDraft, setModelDraft] = createSignal<string | undefined>(undefined)
  const [dimensionDraft, setDimensionDraft] = createSignal<string | undefined>(undefined)
  const [dimensionError, setDimensionError] = createSignal<string | undefined>(undefined)
  const [openrouterProviderDraft, setOpenrouterProviderDraft] = createSignal<string | undefined>(undefined)
  const [storeDrafts, setStoreDrafts] = createSignal<Record<string, string>>({})
  const [credentialDrafts, setCredentialDrafts] = createSignal<Record<string, string>>({})
  const [tuningDrafts, setTuningDrafts] = createSignal<Record<string, string>>({})
  const [tuningErrors, setTuningErrors] = createSignal<Record<string, string>>({})
  const [extensionDraft, setExtensionDraft] = createSignal<string | undefined>(undefined)
  const [extensionError, setExtensionError] = createSignal<string | undefined>(undefined)

  const scopeId = createMemo(
    () => tabConfig?.tabId() ?? session.currentSessionID() ?? session.draftSessionID() ?? COMPOSER,
  )
  const override = createMemo(() => session.sessionIndexing(scopeId()))
  const baseIndexing = createMemo<IndexingConfig>(() => tabConfig?.importedBaseConfig().indexing ?? {})
  const hasOverride = createMemo(() => hasSessionIndexingOverride(override()))
  const profileMismatch = createMemo(() => indexingProfileMismatch(baseIndexing(), override()))

  const tabEnabled = createMemo(() => override()?.enabled === true)
  const explicitWholeWorkspace = createMemo(
    () => Array.isArray(override()?.includePaths) && override()!.includePaths!.length === 0,
  )
  const selectedPaths = createMemo<string[]>(() => {
    const current = override()?.includePaths
    if (Array.isArray(current)) return current
    return normalizeIncludePaths(baseIndexing().includePaths) ?? []
  })
  const extraPaths = createMemo(() => {
    const top = new Set(indexing.subfolders())
    return selectedPaths().filter((p) => !top.has(p))
  })
  const needsFolderBeforeEnable = createMemo(
    () =>
      (!indexing.subfoldersLoaded() || indexing.subfolders().length > 0) &&
      selectedPaths().length === 0 &&
      !explicitWholeWorkspace(),
  )

  const effectiveStatus = createMemo<IndexingStatus>(() => {
    if (!tabEnabled()) return DISABLED_STATUS
    return indexing.statusFor(scopeId())
  })
  const effectiveTone = createMemo(() => indexingTone(effectiveStatus()))
  const effectiveLabel = createMemo(() => formatIndexingLabel(effectiveStatus()))

  const refreshSubfoldersForTab = () => {
    const id = scopeId()
    indexing.refreshSubfolders(isRemoteSessionID(id) ? id : null)
  }

  onMount(() => {
    refreshSubfoldersForTab()
  })

  createEffect(
    on(
      () => server.workspaceDirectory(),
      () => refreshSubfoldersForTab(),
      { defer: true },
    ),
  )

  let skipNextDraftStatusEffect = false

  createEffect(() => {
    const id = scopeId()
    const current = override()
    if (current?.enabled !== true) return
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

  const commitOverride = (patch: Partial<SessionIndexingOverride>) =>
    commitTabIndexingOverride({
      id: scopeId(),
      current: override(),
      patch,
      onBeforeDraftRescan: () => {
        skipNextDraftStatusEffect = true
      },
      setSessionIndexing: (next, id) => session.setSessionIndexing(next, id),
      rescan: (s, o, d) => indexing.rescan(s, o, d),
      requestStatus: (s, o, d) => indexing.requestStatus(s, o, d),
    })

  const switchToDefaultProfile = () => {
    setModelDraft(undefined)
    setDimensionDraft(undefined)
    setExtensionDraft(undefined)
    setExtensionError(undefined)
    commitOverride(inheritDefaultIndexingProfilePatch())
  }

  const setEnabled = (nextEnabled: boolean) => {
    if (nextEnabled && needsFolderBeforeEnable()) {
      if (!indexing.subfoldersLoaded()) {
        refreshSubfoldersForTab()
        setScopeGuardError(
          "Loading workspace subfolders… select a project subfolder below (or explicitly click 'Whole Workspace') first.",
        )
        return
      }
      setScopeGuardError(
        "Select at least one project subfolder below (or explicitly click 'Whole Workspace') before enabling indexing for this tab.",
      )
      return
    }
    setScopeGuardError(undefined)
    if (nextEnabled && !selectedProvider() && kiloAvailable()) {
      commitOverride({
        enabled: true,
        provider: "kilo",
        model: knownKiloModel(effectiveModel()) ?? (kiloDefault() || null),
        dimension: null,
      })
      return
    }
    commitOverride({ enabled: nextEnabled })
  }

  const updateSelectedPaths = (paths: string[]) => {
    const normalized = normalizeIncludePaths(paths) ?? []
    setScopeGuardError(undefined)
    if (normalized.length === 0 && indexing.subfolders().length > 0) {
      // Unchecking the last subfolder pauses indexing rather than silently widening to the entire workspace.
      commitOverride({ enabled: false, includePaths: null })
      return
    }
    commitOverride({ includePaths: normalized })
  }

  const selectWholeWorkspace = () => {
    setScopeGuardError(undefined)
    commitOverride({ includePaths: [] })
  }

  const toggleSubfolder = (folder: string) => {
    const current = selectedPaths()
    if (current.includes(folder)) {
      updateSelectedPaths(current.filter((item) => item !== folder))
      return
    }
    updateSelectedPaths([...current, folder])
  }

  const addCustomPath = () => {
    const trimmed = customPath().trim()
    if (!trimmed) {
      setCustomPathError(undefined)
      return
    }
    const normalized = normalizeIncludePaths([trimmed])
    if (!normalized || normalized.length === 0) {
      setCustomPathError('Enter a workspace-relative folder path without ".." or leading "/".')
      return
    }
    setCustomPathError(undefined)
    updateSelectedPaths([...selectedPaths(), ...normalized])
    setCustomPath("")
  }

  const triggerRescan = () => {
    const id = scopeId()
    const current = override()
    if (!tabEnabled()) return
    if (isRemoteSessionID(id)) {
      indexing.rescan(id)
    } else if (current) {
      indexing.rescan(undefined, current, id)
    }
  }

  // Effective per-tab values (tab override layered on top of imported global defaults)
  const kiloDefault = () => defaultKiloEmbeddingModel(embeds.catalog())
  const kiloModels = createMemo(() => kiloEmbeddingModelOptions(embeds.catalog()))
  const knownKiloModel = (model: string | null | undefined) => resolveKnownKiloEmbeddingModel(embeds.catalog(), model)
  const kiloAvailable = () => !!server.profileData() || provider.authStates()[KILO_PROVIDER_ID] !== undefined

  const selectedProvider = createMemo<ProviderId | undefined>(
    () => override()?.provider ?? baseIndexing().provider ?? (kiloAvailable() ? "kilo" : undefined),
  )
  const effectiveModel = createMemo(() => {
    const o = override()
    if (o && "model" in o) return o.model ?? ""
    return baseIndexing().model ?? ""
  })
  const effectiveDimension = createMemo(() => {
    const o = override()
    if (o && "dimension" in o) return o.dimension ?? undefined
    return baseIndexing().dimension ?? undefined
  })
  const kiloValue = () => knownKiloModel(effectiveModel()) ?? kiloDefault()
  const staleKiloModel = () => selectedProvider() === "kilo" && !!effectiveModel() && !knownKiloModel(effectiveModel())
  const providers = createMemo(() =>
    INDEXING_PROVIDERS.filter((item) => item.value !== "kilo" || kiloAvailable() || selectedProvider() === "kilo"),
  )
  const vectorStore = createMemo(() => {
    const o = override()
    if (o && "vectorStore" in o) return o.vectorStore ?? DEFAULT_VECTOR_STORE
    return baseIndexing().vectorStore ?? DEFAULT_VECTOR_STORE
  })
  const effectiveWatcherMode = createMemo<IndexingWatcherMode>(() => {
    const o = override()
    if (o && "watcherMode" in o) return o.watcherMode ?? "live"
    return baseIndexing().watcherMode ?? "live"
  })
  const effectiveOpenRouterSpecificProvider = createMemo(() => {
    const o = override()
    if (o && "openrouterSpecificProvider" in o) return o.openrouterSpecificProvider ?? ""
    return baseIndexing().openrouter?.specificProvider ?? ""
  })
  const effectiveLanceDbDir = createMemo(() => baseIndexing().lancedb?.directory ?? "")
  const effectiveQdrantUrl = createMemo(() => baseIndexing().qdrant?.url ?? "")

  const saveSharedStoreSetting = (group: "lancedb" | "qdrant", key: "directory" | "url", value: string) => {
    const draftKey = `${group}.${key}`
    if (!(draftKey in storeDrafts())) return
    const current = (baseIndexing()[group] as Record<string, string | undefined> | undefined) ?? {}
    const trimmed = value.trim()
    const previous = (current[key] ?? "").trim()
    setStoreDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== draftKey)))
    if (trimmed === previous) return
    tabConfig?.saveSharedGlobalConfig({
      indexing: {
        [group]: { ...current, [key]: trimmed ? trimmed : null },
      },
    } as Partial<import("../../types/messages").Config>)
  }

  const saveProvider = (next: ProviderId | undefined) => {
    setModelDraft(undefined)
    setDimensionDraft(undefined)
    setDimensionError(undefined)
    if (next === "kilo") {
      const model = knownKiloModel(effectiveModel()) ?? (kiloDefault() || null)
      commitOverride({ provider: next, model, dimension: null })
      return
    }
    if (next && next === baseIndexing().provider) {
      commitOverride({ provider: next, model: undefined, dimension: undefined })
      return
    }
    commitOverride({ provider: next ?? null, model: null, dimension: null })
  }

  const saveModel = (value: string) => {
    setModelDraft(undefined)
    if (selectedProvider() === "kilo") return
    const trimmed = value.trim()
    commitOverride({ model: trimmed || null })
  }

  const clearNumberError = (key: TuningKey | "dimension") => {
    if (key === "dimension") setDimensionError(undefined)
    else setTuningErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([entry]) => entry !== key)))
  }

  const setNumberError = (key: TuningKey | "dimension", message: string) => {
    if (key === "dimension") setDimensionError(message)
    else setTuningErrors((prev) => ({ ...prev, [key]: message }))
  }

  const saveNumber = (
    key: TuningKey | "dimension",
    value: string,
    options?: { integer?: boolean; min?: number; max?: number },
  ) => {
    const trimmed = value.trim()
    if (!trimmed) {
      clearNumberError(key)
      commitOverride({ [key]: null })
      if (key === "dimension") setDimensionDraft(undefined)
      else setTuningDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([entry]) => entry !== key)))
      return
    }
    const parsed = formatNumberRangeError(trimmed, options)
    if (parsed.error) {
      setNumberError(key, parsed.error)
      return
    }
    clearNumberError(key)
    commitOverride({ [key]: parsed.num! })
    if (key === "dimension") setDimensionDraft(undefined)
    else setTuningDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([entry]) => entry !== key)))
  }

  const tuningValue = (key: TuningKey) => {
    const draft = tuningDrafts()[key]
    if (draft !== undefined) return draft
    const o = override()
    const value = o && key in o ? o[key] : baseIndexing()[key]
    return value === undefined || value === null ? "" : String(value)
  }

  const extensionValue = () => {
    const draft = extensionDraft()
    if (draft !== undefined) return draft
    const o = override()
    const list = o && "fileExtensions" in o ? o.fileExtensions : baseIndexing().fileExtensions
    return list?.join(", ") ?? ""
  }

  const saveExtensions = (value: string) => {
    const values = value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
    const invalid = values.find((item) => !isFileExtension(item))
    if (invalid) {
      setExtensionError(language.t("settings.indexing.fileExtensions.invalid", { extension: invalid }))
      return
    }
    commitOverride({ fileExtensions: values.length > 0 ? (parseFileExtensions(value) ?? null) : null })
    setExtensionDraft(undefined)
    setExtensionError(undefined)
  }

  const credFields = createMemo(() => sharedCredentialFields(selectedProvider()))

  const hasSavedSecret = (group: string, key: string) => {
    const value = (baseIndexing()[group as keyof IndexingConfig] as Record<string, string | undefined> | undefined)?.[
      key
    ]
    return Boolean(value && value.trim().length > 0)
  }

  const sharedCredentialValue = (group: string, key: string) => {
    const draftKey = `${group}.${key}`
    const draft = credentialDrafts()[draftKey]
    if (draft !== undefined) return draft
    const value = (baseIndexing()[group as keyof IndexingConfig] as Record<string, string | undefined> | undefined)?.[
      key
    ]
    if (key === "apiKey" && value === REDACTED_SECRET) return ""
    return value ?? ""
  }

  const saveSharedCredential = (group: ProviderId | "qdrant", key: string, value: string) => {
    const draftKey = `${group}.${key}`
    if (!(draftKey in credentialDrafts())) return
    const current =
      (baseIndexing()[group as keyof IndexingConfig] as Record<string, string | undefined> | undefined) ?? {}
    const trimmed = value.trim()
    const previous = (current[key] ?? "").trim()
    setCredentialDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([entry]) => entry !== draftKey)))
    if (key === "apiKey" && trimmed === REDACTED_SECRET) return
    if (key === "apiKey" && !trimmed && previous.length > 0) return
    if (trimmed === previous) return
    tabConfig?.saveSharedGlobalConfig({
      indexing: {
        [group]: { ...current, [key]: trimmed ? trimmed : null },
      },
    } as Partial<import("../../types/messages").Config>)
  }

  const clearSharedCredential = (group: ProviderId | "qdrant", key: string) => {
    const draftKey = `${group}.${key}`
    setCredentialDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([entry]) => entry !== draftKey)))
    const current =
      (baseIndexing()[group as keyof IndexingConfig] as Record<string, string | undefined> | undefined) ?? {}
    tabConfig?.saveSharedGlobalConfig({
      indexing: {
        [group]: { ...current, [key]: null },
      },
    } as Partial<import("../../types/messages").Config>)
  }

  const sharedCredentialSaved = createMemo(() => {
    const group = selectedProvider()
    if (!group || group === "kilo") return false
    const entry = baseIndexing()[group as keyof IndexingConfig] as Record<string, string | undefined> | undefined
    return Boolean(entry?.apiKey || entry?.baseUrl || entry?.region)
  })

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "16px" }}>
      <Show when={profileMismatch()}>
        {(mismatch) => (
          <Card>
            <SettingsRow
              title="This tab uses a different embedding setup than your defaults"
              description={`This tab: ${mismatch().tab}. Your defaults: ${mismatch().base}. Folders indexed by other tabs are not shared with this tab, so the same folder is indexed twice.`}
              last
            >
              <Button size="small" variant="primary" onClick={switchToDefaultProfile}>
                Switch to default embedding profile
              </Button>
            </SettingsRow>
          </Card>
        )}
      </Show>
      <Card>
        <SettingsRow title={language.t("settings.indexing.status.title")} description={effectiveStatus().message}>
          <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
            <span class={`indexing-status-badge indexing-status-badge--${effectiveTone()}`}>{effectiveLabel()}</span>
            <Show when={tabEnabled()}>
              <Button size="small" variant="secondary" onClick={triggerRescan}>
                Re-scan now
              </Button>
            </Show>
            <Button size="small" variant="ghost" onClick={() => vscode.postMessage({ type: "openGlobePanel" })}>
              Globe (All DBs)
            </Button>
          </div>
        </SettingsRow>
        <SettingsRow
          title={language.t("settings.indexing.enable.title")}
          description="Indexes only the folder(s) selected for this tab. Tabs using the same folder and embedding model automatically share a single index worker."
        >
          <Switch checked={tabEnabled()} onChange={setEnabled} hideLabel>
            {language.t("settings.indexing.enable.title")}
          </Switch>
        </SettingsRow>
        <Show when={scopeGuardError()}>
          {(err) => (
            <div class="settings-warning-banner" role="alert">
              {err()}
            </div>
          )}
        </Show>
        <SettingsRow
          title={language.t("settings.indexing.showButton.title")}
          description={language.t("settings.indexing.showButton.description")}
          last={!hasOverride()}
        >
          <Switch
            checked={Boolean(settings()["indexing.showButtonWhenDisabled"] ?? true)}
            onChange={(checked) => updateSetting("indexing.showButtonWhenDisabled", checked)}
            hideLabel
          >
            {language.t("settings.indexing.showButton.title")}
          </Switch>
        </SettingsRow>
        <Show when={hasOverride()}>
          <SettingsRow
            title="Reset tab indexing"
            description="Disable indexing for this tab and clear all per-tab folder and model overrides."
            last
          >
            <Button
              size="small"
              variant="ghost"
              onClick={() => {
                const id = scopeId()
                setScopeGuardError(undefined)
                session.setSessionIndexing(null, id)
                if (!isRemoteSessionID(id)) {
                  indexing.requestStatus(undefined, null, id)
                }
              }}
            >
              Reset
            </Button>
          </SettingsRow>
        </Show>
      </Card>

      {/* Project / Subfolder Scope Card */}
      <Card>
        <div
          data-search-label={language.t("settings.indexing.subfolders.title")}
          style={{ padding: "12px 0", display: "flex", "flex-direction": "column", gap: "10px" }}
        >
          <div
            style={{
              display: "flex",
              "flex-wrap": "wrap",
              "align-items": "center",
              "justify-content": "space-between",
              gap: "8px",
            }}
          >
            <div style={{ display: "flex", "flex-direction": "column", gap: "2px", flex: "1 1 180px", "min-width": 0 }}>
              <span style={{ "font-size": "var(--kilo-font-size-13)", "font-weight": "500" }}>
                {language.t("settings.indexing.subfolders.title")}
              </span>
              <span
                style={{
                  "font-size": "var(--kilo-font-size-12)",
                  color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
                }}
              >
                {language.t("settings.indexing.subfolders.description")}
              </span>
            </div>
            <div style={{ display: "flex", "flex-wrap": "wrap", gap: "6px", "align-items": "center" }}>
              <Button size="small" variant="ghost" onClick={refreshSubfoldersForTab}>
                Refresh
              </Button>
              <Button
                size="small"
                variant={explicitWholeWorkspace() ? "primary" : "secondary"}
                aria-pressed={explicitWholeWorkspace()}
                onClick={selectWholeWorkspace}
              >
                Whole Workspace
              </Button>
            </div>
          </div>

          <Show
            when={indexing.subfoldersLoaded()}
            fallback={
              <div
                style={{
                  "font-size": "var(--kilo-font-size-12)",
                  color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
                }}
              >
                Loading workspace subfolders…
              </div>
            }
          >
            <Show
              when={indexing.subfolders().length > 0}
              fallback={
                <div
                  style={{
                    "font-size": "var(--kilo-font-size-12)",
                    color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
                  }}
                >
                  No top-level subfolders found in this workspace.
                </div>
              }
            >
              <div
                style={{
                  display: "grid",
                  "grid-template-columns": "repeat(auto-fill, minmax(min(200px, 100%), 1fr))",
                  gap: "6px",
                  "max-height": "220px",
                  "overflow-y": "auto",
                  padding: "8px",
                  border: "1px solid var(--border-weak-base)",
                  "border-radius": "6px",
                }}
              >
                <For each={indexing.subfolders()}>
                  {(folder) => {
                    const checked = () => selectedPaths().includes(folder)
                    return (
                      <label
                        style={{
                          display: "flex",
                          "align-items": "center",
                          gap: "8px",
                          cursor: "pointer",
                          "font-size": "var(--kilo-font-size-12)",
                          padding: "2px 4px",
                        }}
                      >
                        <input type="checkbox" checked={checked()} onChange={() => toggleSubfolder(folder)} />
                        <span style={{ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
                          {folder}
                        </span>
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
                    onClick={() => updateSelectedPaths(selectedPaths().filter((item) => item !== pathItem))}
                  >
                    <span>{pathItem}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
              </For>
            </div>
          </Show>

          <div style={{ display: "flex", "flex-wrap": "wrap", gap: "8px", "align-items": "flex-start" }}>
            <div style={{ flex: "1 1 160px", "min-width": 0 }}>
              <TextField
                label="Add nested subfolder path"
                hideLabel
                value={customPath()}
                error={customPathError()}
                validationState={customPathError() ? "invalid" : "valid"}
                placeholder="Add nested subfolder (e.g. uniStemCourseSimulators/app)"
                onChange={(val) => {
                  setCustomPath(val)
                  setCustomPathError(undefined)
                }}
                onKeyDown={(e: KeyboardEvent) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    addCustomPath()
                  }
                }}
              />
            </div>
            <Button size="small" variant="secondary" onClick={addCustomPath} disabled={!customPath().trim()}>
              Add Folder
            </Button>
          </div>
        </div>
      </Card>

      {/* Per-tab Embedding Model */}
      <Card>
        <SettingsRow
          title={language.t("settings.indexing.provider.title")}
          description="Embedding provider for this tab (defaults imported from your stored config)."
        >
          <Select
            options={providers()}
            current={providers().find((item) => item.value === selectedProvider())}
            value={(item) => item.value}
            label={(item) => item.label}
            onSelect={(item) => saveProvider(item?.value as ProviderId | undefined)}
            variant="secondary"
            size="small"
            triggerVariant="settings"
            placeholder={language.t("settings.providers.notSet")}
          />
        </SettingsRow>
        <Show when={selectedProvider() === "kilo"}>
          <Show when={kiloModels().length > 0}>
            <SettingsRow
              title={language.t("settings.indexing.kiloModel.title")}
              description={language.t("settings.indexing.kiloModel.description")}
            >
              <Select
                options={kiloModels()}
                current={kiloModels().find((item) => item.value === kiloValue())}
                value={(item) => item.value}
                label={(item) => item.label}
                onSelect={(item) => commitOverride({ model: item?.value ?? kiloDefault(), dimension: null })}
                variant="secondary"
                size="small"
                triggerVariant="settings"
                placeholder="Select a model"
              />
            </SettingsRow>
          </Show>
        </Show>
        <Show when={selectedProvider() === "openai-compatible" || selectedProvider() === "ollama"}>
          {(() => {
            const group = () => selectedProvider() as "openai-compatible" | "ollama"
            const placeholder = () =>
              group() === "ollama" ? "http://localhost:11434" : "http://127.0.0.1:8311/v1"
            return (
              <SettingsRow
                title={group() === "ollama" ? "Ollama Base URL" : "OpenAI-Compatible Base URL"}
                description="Endpoint base URL stored globally across all tabs (e.g. local embedding proxy)."
              >
                <TextField
                  label={group() === "ollama" ? "Ollama Base URL" : "OpenAI-Compatible Base URL"}
                  hideLabel
                  value={sharedCredentialValue(group(), "baseUrl")}
                  placeholder={placeholder()}
                  onInput={(e: InputEvent) => {
                    const target = e.currentTarget as HTMLInputElement
                    setCredentialDrafts((prev) => ({ ...prev, [`${group()}.baseUrl`]: target.value }))
                  }}
                  onBlur={(e: FocusEvent) => {
                    const target = e.currentTarget as HTMLInputElement
                    saveSharedCredential(group(), "baseUrl", target.value)
                  }}
                  onKeyDown={(e: KeyboardEvent) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      saveSharedCredential(
                        group(),
                        "baseUrl",
                        e.target instanceof HTMLInputElement
                          ? e.target.value
                          : sharedCredentialValue(group(), "baseUrl"),
                      )
                    }
                  }}
                />
              </SettingsRow>
            )
          })()}
        </Show>
        <Show when={selectedProvider() !== "kilo"}>
          <SettingsRow
            title={language.t("settings.indexing.model.title")}
            description={language.t("settings.indexing.model.description")}
          >
            <TextField
              label={language.t("settings.indexing.model.title")}
              hideLabel
              value={modelDraft() ?? effectiveModel()}
              placeholder="e.g. qwen/qwen3-embedding-8b"
              onInput={(e: InputEvent) => setModelDraft((e.currentTarget as HTMLInputElement).value)}
              onBlur={(e: FocusEvent) => {
                if (modelDraft() === undefined) return
                saveModel((e.currentTarget as HTMLInputElement).value)
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  saveModel(e.target instanceof HTMLInputElement ? e.target.value : (modelDraft() ?? effectiveModel()))
                }
              }}
              onChange={(val) => {
                setModelDraft(val)
              }}
            />
          </SettingsRow>
        </Show>
        <SettingsRow
          title={language.t("settings.indexing.dimension.title")}
          description={language.t("settings.indexing.dimension.description")}
          last={selectedProvider() !== "openrouter" && !(selectedProvider() === "kilo" && !kiloAvailable())}
        >
          <TextField
            label={language.t("settings.indexing.dimension.title")}
            hideLabel
            value={resolveDimensionDisplay(dimensionDraft(), staleKiloModel(), effectiveDimension())}
            error={dimensionError()}
            validationState={dimensionError() ? "invalid" : "valid"}
            placeholder={
              selectedProvider() === "kilo" ? "Provided by Kilo" : language.t("settings.indexing.dimension.placeholder")
            }
            disabled={selectedProvider() === "kilo"}
            onInput={(e: InputEvent) => {
              setDimensionDraft((e.currentTarget as HTMLInputElement).value)
              setDimensionError(undefined)
            }}
            onBlur={(e: FocusEvent) => {
              if (dimensionDraft() === undefined) return
              saveNumber("dimension", (e.currentTarget as HTMLInputElement).value, { integer: true, min: 1 })
            }}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault()
                saveNumber(
                  "dimension",
                  e.target instanceof HTMLInputElement
                    ? e.target.value
                    : resolveDimensionDisplay(dimensionDraft(), staleKiloModel(), effectiveDimension()),
                  { integer: true, min: 1 },
                )
              }
            }}
          />
        </SettingsRow>
        <Show when={selectedProvider() === "openrouter"}>
          <SettingsRow
            title={language.t("settings.indexing.openrouterSpecificProvider.title")}
            description={language.t("settings.indexing.openrouterSpecificProvider.description")}
            last
          >
            <TextField
              label={language.t("settings.indexing.openrouterSpecificProvider.title")}
              hideLabel
              value={openrouterProviderDraft() ?? effectiveOpenRouterSpecificProvider()}
              placeholder="optional"
              onInput={(e: InputEvent) => setOpenrouterProviderDraft((e.currentTarget as HTMLInputElement).value)}
              onBlur={(e: FocusEvent) => {
                if (openrouterProviderDraft() === undefined) return
                const value = (e.currentTarget as HTMLInputElement).value.trim()
                setOpenrouterProviderDraft(undefined)
                commitOverride({ openrouterSpecificProvider: value || null })
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  const value = (
                    e.target instanceof HTMLInputElement
                      ? e.target.value
                      : (openrouterProviderDraft() ?? effectiveOpenRouterSpecificProvider())
                  ).trim()
                  setOpenrouterProviderDraft(undefined)
                  commitOverride({ openrouterSpecificProvider: value || null })
                }
              }}
            />
          </SettingsRow>
        </Show>
        <Show when={selectedProvider() === "kilo" && !kiloAvailable()}>
          <SettingsRow
            title={language.t("settings.indexing.kiloSignIn.title")}
            description={language.t("settings.indexing.kiloSignIn.description")}
            last
          >
            <span />
          </SettingsRow>
        </Show>
      </Card>

      {/* Per-tab Vector Store & Tuning */}
      <Card>
        <SettingsRow
          title={language.t("settings.indexing.vectorStore.title")}
          description={language.t("settings.indexing.vectorStore.description")}
        >
          <Select
            options={stores}
            current={stores.find((item) => item.value === vectorStore())}
            value={(item) => item.value}
            label={(item) => item.label}
            onSelect={(item) => commitOverride({ vectorStore: item?.value as "lancedb" | "qdrant" | undefined })}
            variant="secondary"
            size="small"
            triggerVariant="settings"
          />
        </SettingsRow>
        <Show
          when={vectorStore() === "qdrant"}
          fallback={
            <SettingsRow
              title={language.t("settings.indexing.lancedbDirectory.title")}
              description={`${language.t("settings.indexing.lancedbDirectory.description")} Stored globally across all tabs.`}
            >
              <TextField
                label={language.t("settings.indexing.lancedbDirectory.title")}
                hideLabel
                value={storeDrafts()["lancedb.directory"] ?? effectiveLanceDbDir()}
                placeholder={language.t("settings.indexing.lancedbDirectory.placeholder")}
                onInput={(e: InputEvent) =>
                  setStoreDrafts((prev) => ({
                    ...prev,
                    "lancedb.directory": (e.currentTarget as HTMLInputElement).value,
                  }))
                }
                onBlur={(e: FocusEvent) =>
                  saveSharedStoreSetting("lancedb", "directory", (e.currentTarget as HTMLInputElement).value)
                }
                onKeyDown={(e: KeyboardEvent) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    saveSharedStoreSetting(
                      "lancedb",
                      "directory",
                      e.target instanceof HTMLInputElement
                        ? e.target.value
                        : (storeDrafts()["lancedb.directory"] ?? effectiveLanceDbDir()),
                    )
                  }
                }}
              />
            </SettingsRow>
          }
        >
          <SettingsRow
            title={language.t("settings.indexing.qdrantUrl.title")}
            description={`${language.t("settings.indexing.qdrantUrl.description")} Stored globally across all tabs.`}
          >
            <TextField
              label={language.t("settings.indexing.qdrantUrl.title")}
              hideLabel
              value={storeDrafts()["qdrant.url"] ?? effectiveQdrantUrl()}
              placeholder="http://localhost:6333"
              onInput={(e: InputEvent) =>
                setStoreDrafts((prev) => ({
                  ...prev,
                  "qdrant.url": (e.currentTarget as HTMLInputElement).value,
                }))
              }
              onBlur={(e: FocusEvent) =>
                saveSharedStoreSetting("qdrant", "url", (e.currentTarget as HTMLInputElement).value)
              }
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  saveSharedStoreSetting(
                    "qdrant",
                    "url",
                    e.target instanceof HTMLInputElement
                      ? e.target.value
                      : (storeDrafts()["qdrant.url"] ?? effectiveQdrantUrl()),
                  )
                }
              }}
            />
          </SettingsRow>
        </Show>
        <SettingsRow
          title={language.t("settings.indexing.watcherMode.title")}
          description={language.t("settings.indexing.watcherMode.description")}
        >
          <Select
            options={watcherModes}
            current={watcherModes.find((item) => item.value === effectiveWatcherMode())}
            value={(item) => item.value}
            label={(item) => item.label}
            onSelect={(item) => commitOverride({ watcherMode: item?.value })}
            variant="secondary"
            size="small"
            triggerVariant="settings"
          />
        </SettingsRow>
        <SettingsRow
          title={language.t("settings.indexing.fileExtensions.title")}
          description={language.t("settings.indexing.fileExtensions.description")}
        >
          <TextField
            label={language.t("settings.indexing.fileExtensions.title")}
            hideLabel
            value={extensionValue()}
            error={extensionError()}
            validationState={extensionError() ? "invalid" : "valid"}
            placeholder=".php, .js, .css"
            onInput={(e: InputEvent) => {
              setExtensionDraft((e.currentTarget as HTMLInputElement).value)
              setExtensionError(undefined)
            }}
            onBlur={(e: FocusEvent) => {
              if (extensionDraft() === undefined) return
              saveExtensions((e.currentTarget as HTMLInputElement).value)
            }}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault()
                saveExtensions(e.target instanceof HTMLInputElement ? e.target.value : extensionValue())
              }
            }}
          />
        </SettingsRow>
        <For each={tuning}>
          {(item, index) => (
            <SettingsRow
              title={language.t(item.titleKey)}
              description={language.t(item.descriptionKey) || language.t("settings.indexing.tuning.description")}
              last={index() === tuning.length - 1}
            >
              <TextField
                label={language.t(item.titleKey)}
                hideLabel
                value={tuningValue(item.key)}
                error={tuningErrors()[item.key]}
                validationState={tuningErrors()[item.key] ? "invalid" : "valid"}
                placeholder={item.placeholder}
                onInput={(e: InputEvent) => {
                  setTuningDrafts((prev) => ({ ...prev, [item.key]: (e.currentTarget as HTMLInputElement).value }))
                  clearNumberError(item.key)
                }}
                onBlur={(e: FocusEvent) => {
                  if (!(item.key in tuningDrafts())) return
                  const integer = item.key !== "searchMinScore"
                  saveNumber(item.key, (e.currentTarget as HTMLInputElement).value, {
                    integer,
                    min: item.min ?? 0,
                    max: item.max,
                  })
                }}
                onKeyDown={(e: KeyboardEvent) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    const integer = item.key !== "searchMinScore"
                    saveNumber(
                      item.key,
                      e.target instanceof HTMLInputElement ? e.target.value : tuningValue(item.key),
                      {
                        integer,
                        min: item.min ?? 0,
                        max: item.max,
                      },
                    )
                  }
                }}
              />
            </SettingsRow>
          )}
        </For>
      </Card>

      {/* Shared Stored Embedding Credentials (kept global so user never re-enters per tab) */}
      <Show when={credFields().length > 0 || vectorStore() === "qdrant"}>
        <Collapsible variant="ghost">
          <Collapsible.Trigger>
            <span
              style={{
                "font-size": "var(--kilo-font-size-12)",
                "font-weight": "500",
                color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
              }}
            >
              Stored Embedding Credentials (shared across all tabs
              {sharedCredentialSaved() ? " · saved" : ""})
            </span>
            <Collapsible.Arrow />
          </Collapsible.Trigger>
          <Collapsible.Content>
            <Card style={{ "margin-top": "8px" }}>
              <Show when={selectedProvider() && credFields().length > 0}>
                <For each={credFields()}>
                  {(field, index) => {
                    const group = selectedProvider()!
                    const name = INDEXING_PROVIDERS.find((item) => item.value === group)?.label ?? group
                    const savedSecret = () => field.key === "apiKey" && hasSavedSecret(group, field.key)
                    return (
                      <SettingsRow
                        title={`${name} ${field.label}`}
                        description={
                          savedSecret()
                            ? "Saved globally. Enter a new key to replace it, or click Clear to remove."
                            : "Stored globally so you don't need to re-enter it for each tab."
                        }
                        last={index() === credFields().length - 1 && vectorStore() !== "qdrant"}
                      >
                        <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                          <TextField
                            label={`${name} ${field.label}`}
                            hideLabel
                            type={field.key === "apiKey" ? "password" : undefined}
                            value={sharedCredentialValue(group, field.key)}
                            placeholder={savedSecret() ? "•••••••• (saved)" : field.placeholder}
                            onInput={(e: InputEvent) => {
                              const target = e.currentTarget as HTMLInputElement
                              setCredentialDrafts((prev) => ({ ...prev, [`${group}.${field.key}`]: target.value }))
                            }}
                            onBlur={(e: FocusEvent) => {
                              const target = e.currentTarget as HTMLInputElement
                              saveSharedCredential(group, field.key, target.value)
                            }}
                            onKeyDown={(e: KeyboardEvent) => {
                              if (e.key === "Enter") {
                                e.preventDefault()
                                saveSharedCredential(
                                  group,
                                  field.key,
                                  e.target instanceof HTMLInputElement
                                    ? e.target.value
                                    : sharedCredentialValue(group, field.key),
                                )
                              }
                            }}
                          />
                          <Show when={savedSecret()}>
                            <Button
                              size="small"
                              variant="ghost"
                              onClick={() => clearSharedCredential(group, field.key)}
                            >
                              Clear
                            </Button>
                          </Show>
                        </div>
                      </SettingsRow>
                    )
                  }}
                </For>
              </Show>
              <Show when={vectorStore() === "qdrant"}>
                {(() => {
                  const savedQdrantKey = () => hasSavedSecret("qdrant", "apiKey")
                  return (
                    <SettingsRow
                      title={language.t("settings.indexing.qdrantApiKey.title")}
                      description={
                        savedQdrantKey()
                          ? "Saved globally for Qdrant. Enter a new key to replace it, or click Clear to remove."
                          : "Stored globally for Qdrant authentication across all tabs."
                      }
                      last
                    >
                      <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                        <TextField
                          label={language.t("settings.indexing.qdrantApiKey.title")}
                          hideLabel
                          type="password"
                          value={sharedCredentialValue("qdrant", "apiKey")}
                          placeholder={
                            savedQdrantKey() ? "•••••••• (saved)" : language.t("settings.indexing.qdrantApiKey.placeholder")
                          }
                          onInput={(e: InputEvent) => {
                            const target = e.currentTarget as HTMLInputElement
                            setCredentialDrafts((prev) => ({ ...prev, "qdrant.apiKey": target.value }))
                          }}
                          onBlur={(e: FocusEvent) => {
                            const target = e.currentTarget as HTMLInputElement
                            saveSharedCredential("qdrant", "apiKey", target.value)
                          }}
                          onKeyDown={(e: KeyboardEvent) => {
                            if (e.key === "Enter") {
                              e.preventDefault()
                              saveSharedCredential(
                                "qdrant",
                                "apiKey",
                                e.target instanceof HTMLInputElement
                                  ? e.target.value
                                  : sharedCredentialValue("qdrant", "apiKey"),
                              )
                            }
                          }}
                        />
                        <Show when={savedQdrantKey()}>
                          <Button
                            size="small"
                            variant="ghost"
                            onClick={() => clearSharedCredential("qdrant", "apiKey")}
                          >
                            Clear
                          </Button>
                        </Show>
                      </div>
                    </SettingsRow>
                  )
                })()}
              </Show>
            </Card>
          </Collapsible.Content>
        </Collapsible>
      </Show>
    </div>
  )
}

export default IndexingTab
