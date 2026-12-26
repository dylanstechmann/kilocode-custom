import { Button } from "@kilocode/kilo-ui/button"
import { Collapsible } from "@kilocode/kilo-ui/collapsible"
import { Icon } from "@kilocode/kilo-ui/icon"
import { Select } from "@kilocode/kilo-ui/select"
import { Switch } from "@kilocode/kilo-ui/switch"
import { TextField } from "@kilocode/kilo-ui/text-field"
import { Component, For, Show, createMemo, createSignal } from "solid-js"
import { useConfig } from "../../context/config"
import type { OpenRouterProviderRouting, OpenRouterQuantization } from "../../types/messages"
import {
  OPENROUTER_DATA_COLLECTION_OPTIONS,
  OPENROUTER_FALLBACK_OPTIONS,
  OPENROUTER_QUANTIZATIONS,
  OPENROUTER_SORT_OPTIONS,
  buildOpenRouterRoutingPatch,
  buildOpenRouterRoutingResetPatch,
  formatThresholdInput,
  hasOpenRouterRouting,
  isPercentileThreshold,
  parsePositiveNumber,
  parseProviderSlugList,
  readOpenRouterRouting,
  readSortValue,
  toggleQuantization,
} from "./openrouter-routing"

const OpenRouterRoutingSection: Component = () => {
  const { config, updateConfig } = useConfig()
  const [drafts, setDrafts] = createSignal<Record<string, string>>({})

  const routing = createMemo(() => readOpenRouterRouting(config()))
  const sortValue = createMemo(() => readSortValue(routing().sort))
  const hasRouting = createMemo(() => hasOpenRouterRouting(routing()))

  const save = (patch: Partial<OpenRouterProviderRouting>) => {
    updateConfig(buildOpenRouterRoutingPatch(patch))
  }

  const clearDraft = (key: string) => {
    setDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([entry]) => entry !== key)))
  }

  const listValue = (key: "order" | "only" | "ignore") => {
    const draft = drafts()[key]
    if (draft !== undefined) return draft
    return routing()[key]?.join(", ") ?? ""
  }

  const numberValue = (key: "preferred_min_throughput" | "preferred_max_latency") => {
    const draft = drafts()[key]
    if (draft !== undefined) return draft
    return formatThresholdInput(routing()[key])
  }

  const thresholdPlaceholder = (key: "preferred_min_throughput" | "preferred_max_latency", fallback: string) =>
    isPercentileThreshold(routing()[key]) ? "Custom percentiles (JSON)" : fallback

  const saveList = (key: "order" | "only" | "ignore", value: string) => {
    if (drafts()[key] === undefined) return
    save({ [key]: parseProviderSlugList(value) })
    clearDraft(key)
  }

  const saveNumber = (key: "preferred_min_throughput" | "preferred_max_latency", value: string) => {
    if (drafts()[key] === undefined) return
    const parsed = parsePositiveNumber(value)
    if (parsed !== undefined) save({ [key]: parsed })
    clearDraft(key)
  }

  const fallbacksValue = createMemo(() => {
    const current = routing().allow_fallbacks
    if (current === true) return "allow"
    if (current === false) return "deny"
    return ""
  })

  const dataCollectionValue = createMemo(() => routing().data_collection ?? "")

  return (
    <div
      style={{
        width: "100%",
        "padding-top": "8px",
        "margin-top": "4px",
        "border-top": "1px dashed var(--border-weak-base)",
        display: "flex",
        "flex-direction": "column",
        gap: "10px",
      }}
    >
      <div
        style={{
          display: "flex",
          "flex-wrap": "wrap",
          "align-items": "center",
          "justify-content": "space-between",
          gap: "12px",
        }}
      >
        <div
          style={{
            display: "flex",
            "flex-direction": "column",
            gap: "2px",
            flex: "1",
            "min-width": "min(180px, 100%)",
          }}
        >
          <span
            style={{ "font-size": "var(--kilo-font-size-13)", "font-weight": "500", color: "var(--vscode-foreground)" }}
          >
            Provider Sorting
          </span>
          <span style={{ "font-size": "var(--kilo-font-size-11)", color: "var(--vscode-descriptionForeground)" }}>
            Sort OpenRouter providers by price, throughput, or latency. Also inherited by OpenRouter embeddings when
            Specific Provider is unset.
          </span>
        </div>
        <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
          <Select
            options={[...OPENROUTER_SORT_OPTIONS]}
            current={OPENROUTER_SORT_OPTIONS.find((item) => item.value === sortValue())}
            value={(item) => item.value}
            label={(item) => item.label}
            onSelect={(item) => save({ sort: item?.value ? item.value : null })}
            variant="secondary"
            size="small"
            triggerVariant="settings"
          />
          <Show when={hasRouting()}>
            <Button size="small" variant="ghost" onClick={() => updateConfig(buildOpenRouterRoutingResetPatch())}>
              Reset
            </Button>
          </Show>
        </div>
      </div>

      <Collapsible variant="ghost">
        <Collapsible.Trigger
          style={{
            padding: "4px 0",
            display: "flex",
            "align-items": "center",
            gap: "6px",
            "font-size": "var(--kilo-font-size-12)",
            color: "var(--vscode-descriptionForeground)",
          }}
        >
          <Collapsible.Arrow />
          <Icon name="settings-gear" size="small" />
          <span>Advanced Routing (quantization, ZDR, throughput/latency, allow/ignore)</span>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <div
            style={{
              display: "flex",
              "flex-direction": "column",
              gap: "10px",
              padding: "10px 0 4px 12px",
            }}
          >
            <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
              <span style={{ "font-size": "var(--kilo-font-size-12)", "font-weight": "500" }}>Quantizations</span>
              <div style={{ display: "flex", "flex-wrap": "wrap", gap: "6px" }}>
                <For each={OPENROUTER_QUANTIZATIONS}>
                  {(quant: OpenRouterQuantization) => {
                    const active = () => Boolean(routing().quantizations?.includes(quant))
                    return (
                      <Button
                        size="small"
                        variant={active() ? "primary" : "secondary"}
                        onClick={() => save({ quantizations: toggleQuantization(routing().quantizations, quant) })}
                      >
                        {quant}
                      </Button>
                    )
                  }}
                </For>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                "flex-wrap": "wrap",
                "align-items": "center",
                "justify-content": "space-between",
                gap: "12px",
              }}
            >
              <span style={{ "font-size": "var(--kilo-font-size-12)" }}>Zero Data Retention (ZDR) only</span>
              <Switch
                checked={routing().zdr === true}
                onChange={(checked) => save({ zdr: checked ? true : null })}
                hideLabel
              >
                Zero Data Retention (ZDR) only
              </Switch>
            </div>

            <div
              style={{
                display: "flex",
                "flex-wrap": "wrap",
                "align-items": "center",
                "justify-content": "space-between",
                gap: "12px",
              }}
            >
              <span style={{ "font-size": "var(--kilo-font-size-12)" }}>Data Collection</span>
              <Select
                options={[...OPENROUTER_DATA_COLLECTION_OPTIONS]}
                current={OPENROUTER_DATA_COLLECTION_OPTIONS.find((item) => item.value === dataCollectionValue())}
                value={(item) => item.value}
                label={(item) => item.label}
                onSelect={(item) => save({ data_collection: item?.value ? item.value : null })}
                variant="secondary"
                size="small"
                triggerVariant="settings"
              />
            </div>

            <div
              style={{
                display: "flex",
                "flex-wrap": "wrap",
                "align-items": "center",
                "justify-content": "space-between",
                gap: "12px",
              }}
            >
              <span style={{ "font-size": "var(--kilo-font-size-12)" }}>Allow Fallbacks</span>
              <Select
                options={[...OPENROUTER_FALLBACK_OPTIONS]}
                current={OPENROUTER_FALLBACK_OPTIONS.find((item) => item.value === fallbacksValue())}
                value={(item) => item.value}
                label={(item) => item.label}
                onSelect={(item) =>
                  save({
                    allow_fallbacks: item?.value === "allow" ? true : item?.value === "deny" ? false : null,
                  })
                }
                variant="secondary"
                size="small"
                triggerVariant="settings"
              />
            </div>

            <div
              style={{
                display: "grid",
                "grid-template-columns": "repeat(auto-fit, minmax(min(130px, 100%), 1fr))",
                gap: "8px",
              }}
            >
              <TextField
                label="Min Throughput (tok/s)"
                placeholder={thresholdPlaceholder("preferred_min_throughput", "e.g. 50")}
                value={numberValue("preferred_min_throughput")}
                onInput={(e: InputEvent) =>
                  setDrafts((prev) => ({
                    ...prev,
                    preferred_min_throughput: (e.currentTarget as HTMLInputElement).value,
                  }))
                }
                onBlur={(e: FocusEvent) =>
                  saveNumber("preferred_min_throughput", (e.currentTarget as HTMLInputElement).value)
                }
              />
              <TextField
                label="Max Latency (seconds)"
                placeholder={thresholdPlaceholder("preferred_max_latency", "e.g. 2.5")}
                value={numberValue("preferred_max_latency")}
                onInput={(e: InputEvent) =>
                  setDrafts((prev) => ({
                    ...prev,
                    preferred_max_latency: (e.currentTarget as HTMLInputElement).value,
                  }))
                }
                onBlur={(e: FocusEvent) =>
                  saveNumber("preferred_max_latency", (e.currentTarget as HTMLInputElement).value)
                }
              />
            </div>

            <TextField
              label="Provider Order (comma-separated slugs)"
              placeholder="e.g. deepinfra, fireworks, together"
              value={listValue("order")}
              onInput={(e: InputEvent) =>
                setDrafts((prev) => ({ ...prev, order: (e.currentTarget as HTMLInputElement).value }))
              }
              onBlur={(e: FocusEvent) => saveList("order", (e.currentTarget as HTMLInputElement).value)}
            />
            <TextField
              label="Only Providers (comma-separated slugs)"
              placeholder="e.g. anthropic, amazon-bedrock"
              value={listValue("only")}
              onInput={(e: InputEvent) =>
                setDrafts((prev) => ({ ...prev, only: (e.currentTarget as HTMLInputElement).value }))
              }
              onBlur={(e: FocusEvent) => saveList("only", (e.currentTarget as HTMLInputElement).value)}
            />
            <TextField
              label="Ignore Providers (comma-separated slugs)"
              placeholder="e.g. azure, google-vertex"
              value={listValue("ignore")}
              onInput={(e: InputEvent) =>
                setDrafts((prev) => ({ ...prev, ignore: (e.currentTarget as HTMLInputElement).value }))
              }
              onBlur={(e: FocusEvent) => saveList("ignore", (e.currentTarget as HTMLInputElement).value)}
            />
          </div>
        </Collapsible.Content>
      </Collapsible>
    </div>
  )
}

export default OpenRouterRoutingSection
