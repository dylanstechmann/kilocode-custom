import { describe, expect, it } from "bun:test"
import type { SessionInfo } from "../../webview-ui/src/types/messages"
import {
  getSubagentModel,
  getSubagentRequest,
  moveSubagentModel,
  setSubagentModel,
} from "../../webview-ui/src/context/session-subagent-model"

const alpha = { providerID: "provider-a", modelID: "model-a" }
const beta = { providerID: "provider-b", modelID: "model-b" }
const restored = (id: string, subagentModel: SessionInfo["subagentModel"]): SessionInfo => ({
  id,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  subagentModel,
})

describe("scoped subagent selections", () => {
  it("keeps two conversation choices independent", () => {
    let selections = setSubagentModel({}, "session-a", alpha)
    selections = setSubagentModel(selections, "session-b", beta)
    expect(getSubagentModel(selections, {}, "session-a")).toEqual(alpha)
    expect(getSubagentModel(selections, {}, "session-b")).toEqual(beta)
    expect(getSubagentRequest(selections, "session-a")).toEqual(alpha)
    expect(getSubagentRequest(selections, "session-b")).toEqual(beta)
    expect(getSubagentRequest(selections, "missing")).toBeUndefined()
  })

  it("restores persisted sessions and treats clear as inherit", () => {
    const sessions = { "session-a": restored("session-a", alpha) }
    expect(getSubagentModel({}, sessions, "session-a")).toEqual(alpha)
    expect(getSubagentModel({}, sessions, "session-b")).toBeNull()
    const cleared = setSubagentModel({}, "session-a", null)
    expect(getSubagentModel(cleared, sessions, "session-a")).toBeNull()
    expect(getSubagentRequest(cleared, "session-a")).toBeNull()
    expect(getSubagentRequest({}, "session-a")).toBeUndefined()
  })

  it("moves a fresh draft choice to its promoted session", () => {
    const drafts = setSubagentModel({}, "draft-a", alpha)
    const selections = moveSubagentModel(drafts, "draft-a", "session-a")
    expect(getSubagentModel(selections, {}, "session-a")).toEqual(alpha)
    expect(getSubagentModel(selections, {}, "draft-a")).toBeNull()
    expect(moveSubagentModel(selections, "missing", "session-b")).toBe(selections)
  })
})
