import { describe, expect, it } from "bun:test"
import type { KiloClient, Session } from "@kilocode/sdk/v2/client"
import {
  SUBAGENT_MODEL_METADATA_KEY,
  parseSubagentModel,
  sessionSubagentModel,
  updateSubagentModel,
  withSubagentModel,
} from "../../src/shared/subagent-model"

const alpha = { providerID: "provider-a", modelID: "model-a" }
const beta = { providerID: "provider-b", modelID: "model-b" }

describe("session subagent metadata", () => {
  it("validates structured choices and ignores malformed persisted values", () => {
    expect(parseSubagentModel(alpha)).toEqual(alpha)
    expect(parseSubagentModel({ providerID: " provider-a ", modelID: " model-a " })).toEqual(alpha)
    for (const value of [null, "model", {}, { providerID: "provider-a" }, { providerID: " ", modelID: "model-a" }]) {
      expect(parseSubagentModel(value)).toBeNull()
    }
    expect(sessionSubagentModel({ [SUBAGENT_MODEL_METADATA_KEY]: beta })).toEqual(beta)
  })

  it("sets and clears only the dedicated key", () => {
    const saved = withSubagentModel({ retained: true }, alpha)
    expect(saved).toEqual({ retained: true, [SUBAGENT_MODEL_METADATA_KEY]: alpha })
    expect(withSubagentModel(saved, null)).toEqual({ retained: true })
    expect(withSubagentModel({ retained: true, [SUBAGENT_MODEL_METADATA_KEY]: "stale" }, null)).toEqual({
      retained: true,
    })
  })

  it("persists independent choices for two parent sessions and clears one without touching the other", async () => {
    const sessions: Record<string, Session> = {
      "session-a": { id: "session-a", metadata: { retained: "a" } } as Session,
      "session-b": { id: "session-b", metadata: { retained: "b" } } as Session,
    }
    const updates: Array<{ sessionID: string; directory: string; metadata?: Record<string, unknown> }> = []
    const client = {
      session: {
        get: async (input: { sessionID: string }) => ({ data: sessions[input.sessionID] }),
        update: async (input: { sessionID: string; directory: string; metadata?: Record<string, unknown> }) => {
          updates.push(input)
          sessions[input.sessionID] = { ...sessions[input.sessionID], metadata: input.metadata }
          return { data: sessions[input.sessionID] }
        },
      },
    } as unknown as KiloClient

    await updateSubagentModel({ client, sessionID: "session-a", directory: "/worktrees/a", model: alpha })
    await updateSubagentModel({ client, sessionID: "session-b", directory: "/worktrees/b", model: beta })
    await updateSubagentModel({ client, sessionID: "session-a", directory: "/worktrees/a", model: null })

    expect(sessionSubagentModel(sessions["session-a"].metadata)).toBeNull()
    expect(sessionSubagentModel(sessions["session-b"].metadata)).toEqual(beta)
    expect(sessions["session-a"].metadata).toEqual({ retained: "a" })
    expect(sessions["session-b"].metadata).toEqual({ retained: "b", [SUBAGENT_MODEL_METADATA_KEY]: beta })
    expect(updates.map((item) => item.directory)).toEqual(["/worktrees/a", "/worktrees/b", "/worktrees/a"])
  })

  it("does not rewrite an unchanged selection", async () => {
    const current = { id: "session-a", metadata: { [SUBAGENT_MODEL_METADATA_KEY]: alpha } } as Session
    let writes = 0
    const client = {
      session: {
        get: async () => ({ data: current }),
        update: async () => {
          writes++
          return { data: current }
        },
      },
    } as unknown as KiloClient
    await updateSubagentModel({ client, sessionID: "session-a", directory: "/repo", model: alpha })
    expect(writes).toBe(0)
  })
})
