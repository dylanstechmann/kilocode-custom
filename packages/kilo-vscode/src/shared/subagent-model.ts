import type { KiloClient, Session } from "@kilocode/sdk/v2/client"

export const SUBAGENT_MODEL_METADATA_KEY = "kilo.subagent_model"

export interface SubagentModelSelection {
  providerID: string
  modelID: string
}

export function parseSubagentModel(value: unknown): SubagentModelSelection | null {
  if (!value || typeof value !== "object") return null
  const item = value as { providerID?: unknown; modelID?: unknown }
  if (typeof item.providerID !== "string" || typeof item.modelID !== "string") return null
  const providerID = item.providerID.trim()
  const modelID = item.modelID.trim()
  if (!providerID || !modelID) return null
  return { providerID, modelID }
}

export function sessionSubagentModel(metadata: Record<string, unknown> | undefined) {
  return parseSubagentModel(metadata?.[SUBAGENT_MODEL_METADATA_KEY])
}

export function withSubagentModel(metadata: Record<string, unknown> | undefined, value: SubagentModelSelection | null) {
  const next = { ...metadata }
  if (value === null) {
    delete next[SUBAGENT_MODEL_METADATA_KEY]
    return next
  }
  const model = parseSubagentModel(value)
  if (!model) throw new Error("Invalid subagent model selection")
  next[SUBAGENT_MODEL_METADATA_KEY] = model
  return next
}

export async function updateSubagentModel(input: {
  client: KiloClient
  sessionID: string
  directory: string
  model: SubagentModelSelection | null
}): Promise<Session> {
  const { data: current } = await input.client.session.get(
    { sessionID: input.sessionID, directory: input.directory },
    { throwOnError: true },
  )
  const metadata = withSubagentModel(current.metadata, input.model)
  const before = sessionSubagentModel(current.metadata)
  const after = sessionSubagentModel(metadata)
  if (input.model === null && current.metadata?.[SUBAGENT_MODEL_METADATA_KEY] === undefined) return current
  if (after && before?.providerID === after.providerID && before?.modelID === after.modelID) return current
  const { data: updated } = await input.client.session.update(
    { sessionID: input.sessionID, directory: input.directory, metadata },
    { throwOnError: true },
  )
  return updated
}
