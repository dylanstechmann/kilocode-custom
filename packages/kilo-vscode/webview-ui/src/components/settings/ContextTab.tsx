import { Component, Show, createMemo, createSignal } from "solid-js"
import { Switch } from "@kilocode/kilo-ui/switch"
import { TextField } from "@kilocode/kilo-ui/text-field"
import { Card } from "@kilocode/kilo-ui/card"
import { Button } from "@kilocode/kilo-ui/button"

import { useConfig } from "../../context/config"
import { useTabConfig } from "../../context/tab-config"
import { useLanguage } from "../../context/language"
import { useMemory } from "../../context/memory"
import { useProvider } from "../../context/provider"
import { useSession } from "../../context/session"
import SettingsRow from "./SettingsRow"
import PatternList from "./PatternList"

const ContextTab: Component<{ onNavigateToModels?: () => void }> = (props) => {
  const { config, updateConfig } = useConfig()
  const tabConfig = useTabConfig()
  const memory = useMemory()
  const provider = useProvider()
  const session = useSession()
  const language = useLanguage()

  const [limitDraft, setLimitDraft] = createSignal<string | undefined>(undefined)
  const [limitError, setLimitError] = createSignal<string | undefined>(undefined)
  const [contextWindowDraft, setContextWindowDraft] = createSignal<string | undefined>(undefined)
  const [contextWindowError, setContextWindowError] = createSignal<string | undefined>(undefined)

  const patterns = () => config().watcher?.ignore ?? []
  const limit = () => {
    const draft = limitDraft()
    if (draft !== undefined) return draft
    const value = config().compaction?.threshold_percent
    return value === null || value === undefined ? "" : String(value)
  }
  const contextWindow = () => {
    const draft = contextWindowDraft()
    if (draft !== undefined) return draft
    const value = config().compaction?.context_window
    return value === null || value === undefined ? "" : String(value)
  }

  const activeSelection = createMemo(() => session.selected(tabConfig?.tabId()))
  const activeModel = createMemo(() => {
    const sel = activeSelection()
    return sel ? provider.findModel(sel) : undefined
  })
  const detectedModelContext = createMemo(() => {
    const m = activeModel()
    const ctx = m?.limit?.context ?? m?.contextLength ?? 0
    return typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0 ? ctx : 0
  })
  const effectiveContextWindow = createMemo(() => {
    const override = config().compaction?.context_window
    if (typeof override === "number" && Number.isFinite(override) && override > 0) return override
    return detectedModelContext()
  })
  const thresholdTokens = createMemo(() => {
    const pct = config().compaction?.threshold_percent
    const ctx = effectiveContextWindow()
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0 || ctx <= 0) return undefined
    return Math.floor((ctx * pct) / 100)
  })
  const missingContextWindow = createMemo(() => {
    const pct = config().compaction?.threshold_percent
    return (
      config().compaction?.auto !== false &&
      typeof pct === "number" &&
      pct > 0 &&
      effectiveContextWindow() === 0
    )
  })

  const commitLimit = (value: string) => {
    const raw = value.trim()
    if (!raw) {
      setLimitDraft(undefined)
      setLimitError(undefined)
      updateConfig({ compaction: { ...config().compaction, threshold_percent: null } })
      return
    }

    const percent = Number(raw)
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) {
      setLimitError("Enter a percentage between 1 and 100.")
      return
    }
    setLimitDraft(undefined)
    setLimitError(undefined)
    updateConfig({ compaction: { ...config().compaction, threshold_percent: percent } })
  }

  const commitContextWindow = (value: string) => {
    const raw = value.trim()
    if (!raw) {
      setContextWindowDraft(undefined)
      setContextWindowError(undefined)
      updateConfig({ compaction: { ...config().compaction, context_window: null } })
      return
    }

    const tokens = Number(raw)
    if (!Number.isFinite(tokens) || !Number.isInteger(tokens) || tokens < 1024) {
      setContextWindowError("Enter a whole number of tokens (>= 1024).")
      return
    }
    setContextWindowDraft(undefined)
    setContextWindowError(undefined)
    updateConfig({ compaction: { ...config().compaction, context_window: tokens } })
  }

  const memoryStats = () => {
    const status = memory.status()
    if (!status) return language.t("settings.context.memory.status.notLoaded")
    if (!status.state.enabled) return language.t("settings.context.memory.status.disabled")
    if (status.index.estimatedTokens === 0) return language.t("chat.memory.project.empty")
    const tokens = status.index.estimatedTokens.toLocaleString(language.locale())
    return language.t("settings.context.memory.status.enabledTokens", { tokens })
  }

  return (
    <div>
      <h4 style={{ "margin-top": "0", "margin-bottom": "8px" }}>{language.t("settings.context.memory.title")}</h4>
      <Card>
        <SettingsRow title={language.t("settings.context.memory.project.title")} description={memoryStats()}>
          <Switch
            checked={memory.enabled()}
            onChange={(checked) => (checked ? memory.enable() : memory.disable())}
            hideLabel
            disabled={memory.pending()}
          >
            {language.t("settings.context.memory.project.title")}
          </Switch>
        </SettingsRow>
        <SettingsRow
          title={language.t("settings.context.memory.autoSave.title")}
          description={language.t("settings.context.memory.autoSave.description")}
        >
          <Switch
            checked={memory.status()?.state.autoConsolidate ?? true}
            onChange={(checked) => memory.auto(checked ? "on" : "off")}
            hideLabel
            disabled={memory.pending() || !memory.status()}
          >
            {language.t("settings.context.memory.autoSave.title")}
          </Switch>
        </SettingsRow>
        <SettingsRow
          title={language.t("settings.context.memory.storage.title")}
          description={
            memory.enabled()
              ? language.t("settings.context.memory.storage.path", { path: memory.status()!.root })
              : language.t("settings.context.memory.storage.enable")
          }
          last
        >
          <Button
            variant="secondary"
            size="small"
            icon="eye"
            disabled={memory.loading() || memory.pending() || !memory.enabled() || memory.totalTokens() === 0}
            onClick={() => memory.inspect()}
          >
            {language.t("settings.context.memory.inspect")}
          </Button>
        </SettingsRow>
        <Show when={memory.error()}>
          {(err) => (
            <div
              style={{
                padding: "8px 12px",
                color: "var(--vscode-errorForeground)",
                "font-size": "var(--kilo-font-size-12)",
              }}
            >
              {err()}
            </div>
          )}
        </Show>
      </Card>

      {/* Compaction settings */}
      <h4 style={{ "margin-top": "16px", "margin-bottom": "8px" }}>
        {language.t("settings.context.compaction.title")}
      </h4>
      <Card>
        <SettingsRow
          title={language.t("settings.context.autoCompaction.title")}
          description={language.t("settings.context.autoCompaction.description")}
        >
          <Switch
            checked={config().compaction?.auto ?? true}
            onChange={(checked) => updateConfig({ compaction: { ...config().compaction, auto: checked } })}
            hideLabel
          >
            {language.t("settings.context.autoCompaction.title")}
          </Switch>
        </SettingsRow>
        <SettingsRow
          title={language.t("settings.context.compactionLimit.title")}
          description={
            thresholdTokens() !== undefined
              ? `${language.t("settings.context.compactionLimit.description")} Triggers around ${thresholdTokens()!.toLocaleString(language.locale())} tokens (${config().compaction?.threshold_percent}% of ${effectiveContextWindow().toLocaleString(language.locale())}).`
              : language.t("settings.context.compactionLimit.description")
          }
        >
          <div style={{ display: "flex", "align-items": "center", gap: "6px", width: "120px" }}>
            <TextField
              type="number"
              min="1"
              max="100"
              step="1"
              value={limit()}
              error={limitError()}
              validationState={limitError() ? "invalid" : "valid"}
              placeholder="80"
              onInput={(e: InputEvent) => {
                setLimitDraft((e.currentTarget as HTMLInputElement).value)
                setLimitError(undefined)
              }}
              onBlur={(e: FocusEvent) => {
                if (limitDraft() === undefined) return
                commitLimit((e.currentTarget as HTMLInputElement).value)
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  commitLimit(e.target instanceof HTMLInputElement ? e.target.value : limit())
                }
              }}
              hideLabel
              label={language.t("settings.context.compactionLimit.title")}
            />
            <span style={{ color: "var(--text-weak-base, var(--vscode-descriptionForeground))" }}>%</span>
          </div>
        </SettingsRow>
        <SettingsRow
          title={language.t("settings.context.contextWindow.title")}
          description={
            detectedModelContext() > 0
              ? `${language.t("settings.context.contextWindow.description")} Active model reports ${detectedModelContext().toLocaleString(language.locale())} tokens.`
              : language.t("settings.context.contextWindow.description")
          }
        >
          <div style={{ width: "150px" }}>
            <TextField
              type="number"
              min="1024"
              step="1024"
              value={contextWindow()}
              error={contextWindowError()}
              validationState={contextWindowError() ? "invalid" : "valid"}
              placeholder={detectedModelContext() > 0 ? String(detectedModelContext()) : "e.g. 131072"}
              onInput={(e: InputEvent) => {
                setContextWindowDraft((e.currentTarget as HTMLInputElement).value)
                setContextWindowError(undefined)
              }}
              onBlur={(e: FocusEvent) => {
                if (contextWindowDraft() === undefined) return
                commitContextWindow((e.currentTarget as HTMLInputElement).value)
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  commitContextWindow(e.target instanceof HTMLInputElement ? e.target.value : contextWindow())
                }
              }}
              hideLabel
              label={language.t("settings.context.contextWindow.title")}
            />
          </div>
        </SettingsRow>
        <Show when={missingContextWindow()}>
          <div class="settings-warning-banner" role="alert">
            Active model{" "}
            {activeSelection() ? `(${activeSelection()!.providerID}/${activeSelection()!.modelID})` : ""} does not
            report a context window size. Enter a Context Window above (or edit the custom model under Providers) so
            auto-compaction at {config().compaction?.threshold_percent}% can trigger.
          </div>
        </Show>
        <SettingsRow
          title={language.t("settings.context.prune.title")}
          description={language.t("settings.context.prune.description")}
          last
        >
          <Switch
            checked={config().compaction?.prune ?? true}
            onChange={(checked) => updateConfig({ compaction: { ...config().compaction, prune: checked } })}
            hideLabel
          >
            {language.t("settings.context.prune.title")}
          </Switch>
        </SettingsRow>
      </Card>
      <p
        data-slot="context-models-hint"
        style={{
          "margin-top": "8px",
          "font-size": "var(--kilo-font-size-12)",
          "text-align": "right",
          color: "var(--text-weak-base, var(--vscode-descriptionForeground))",
        }}
      >
        <a
          href="#"
          style={{
            color: "var(--vscode-textLink-foreground)",
            "text-decoration": "none",
            cursor: "pointer",
          }}
          onClick={(e) => {
            e.preventDefault()
            props.onNavigateToModels?.()
          }}
        >
          {language.t("settings.context.compactionModel.hint")}
        </a>
      </p>

      <h4 style={{ "margin-top": "16px", "margin-bottom": "8px" }}>{language.t("settings.context.watcherPatterns")}</h4>

      <PatternList
        patterns={patterns()}
        description={language.t("settings.context.watcherPatterns.description")}
        placeholder="e.g. **/node_modules/**"
        onChange={(ignore) => updateConfig({ watcher: { ignore } })}
      />
    </div>
  )
}

export default ContextTab
