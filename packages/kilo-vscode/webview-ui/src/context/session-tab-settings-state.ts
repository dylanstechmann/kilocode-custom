import type { AgentConfig, Config, ModelSelection, SessionInfo, SessionTabSettings } from "../types/messages"
import { parseModelString } from "../../../src/shared/provider-model"

export type TabSettingsSelections = Record<string, SessionTabSettings | null>

export function getTabSettings(
  selections: TabSettingsSelections,
  sessions: Record<string, SessionInfo>,
  id: string | undefined,
): SessionTabSettings | null {
  if (!id) return null
  if (Object.prototype.hasOwnProperty.call(selections, id)) return selections[id] ?? null
  return sessions[id]?.tabSettings ?? null
}

export function setTabSettings(
  selections: TabSettingsSelections,
  id: string,
  settings: SessionTabSettings | null,
): TabSettingsSelections {
  return { ...selections, [id]: settings }
}

export function moveTabSettings(
  selections: TabSettingsSelections,
  from: string,
  to: string,
): TabSettingsSelections {
  if (!Object.prototype.hasOwnProperty.call(selections, from)) return selections
  const next = { ...selections, [to]: selections[from] ?? null }
  delete next[from]
  return next
}

export function getTabSettingsRequest(
  selections: TabSettingsSelections,
  id: string | undefined,
): SessionTabSettings | null | undefined {
  if (!id || !Object.prototype.hasOwnProperty.call(selections, id)) return undefined
  return selections[id] ?? null
}

export function hasTabSettingsOverride(settings: SessionTabSettings | null | undefined): boolean {
  if (!settings) return false
  const hasConfig = Boolean(settings.config && Object.keys(settings.config).length > 0)
  const hasUi = Boolean(settings.settings && Object.keys(settings.settings).length > 0)
  return hasConfig || hasUi
}

export function resolveTabModeModel(
  base: Config,
  tabConfig: Partial<Config> | undefined,
  agentName: string,
): ModelSelection | null {
  const tabAgent = tabConfig?.agent?.[agentName]
  if (tabAgent && "model" in tabAgent) return parseModelString(tabAgent.model ?? undefined)
  return parseModelString(base.agent?.[agentName]?.model)
}

export function resolveTabGlobalModel(base: Config, tabConfig: Partial<Config> | undefined): ModelSelection | null {
  if (tabConfig && "model" in tabConfig) return parseModelString(tabConfig.model ?? undefined)
  return parseModelString(base.model)
}

export function resolveTabAgentConfig(
  base: Config,
  tabConfig: Partial<Config> | undefined,
  agent: string,
): AgentConfig | undefined {
  const tabAgent = tabConfig?.agent?.[agent]
  const baseAgent = base.agent?.[agent]
  return tabAgent ? { ...baseAgent, ...tabAgent } : baseAgent
}

export function resolveEffectiveContextLimit(
  base: Config,
  tabConfig: Partial<Config> | undefined,
  modelLimit: number | undefined,
): number | undefined {
  const tabCompaction = tabConfig?.compaction
  const overrideWindow =
    tabCompaction && "context_window" in tabCompaction
      ? tabCompaction.context_window
      : base.compaction?.context_window
  return typeof overrideWindow === "number" && Number.isFinite(overrideWindow) && overrideWindow > 0
    ? overrideWindow
    : modelLimit
}
