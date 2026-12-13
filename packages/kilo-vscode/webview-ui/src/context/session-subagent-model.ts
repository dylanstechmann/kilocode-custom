import type { ModelSelection, SessionInfo } from "../types/messages"

export type SubagentSelections = Record<string, ModelSelection | null>

export function getSubagentModel(
  selections: SubagentSelections,
  sessions: Record<string, SessionInfo>,
  id: string | undefined,
): ModelSelection | null {
  if (!id) return null
  if (Object.prototype.hasOwnProperty.call(selections, id)) return selections[id] ?? null
  return sessions[id]?.subagentModel ?? null
}

export function setSubagentModel(selections: SubagentSelections, id: string, model: ModelSelection | null) {
  return { ...selections, [id]: model }
}

export function moveSubagentModel(selections: SubagentSelections, from: string, to: string) {
  if (!Object.prototype.hasOwnProperty.call(selections, from)) return selections
  const next = { ...selections, [to]: selections[from] ?? null }
  delete next[from]
  return next
}

export function getSubagentRequest(selections: SubagentSelections, id: string | undefined) {
  if (!id || !Object.prototype.hasOwnProperty.call(selections, id)) return undefined
  return selections[id] ?? null
}
