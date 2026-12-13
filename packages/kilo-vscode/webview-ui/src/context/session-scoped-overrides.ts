import { produce, type SetStoreFunction } from "solid-js/store"
import type { ModelSelection, SessionIndexingOverride, SessionInfo, SessionUpdate, WebviewMessage } from "../types/messages"
import { COMPOSER } from "./session-model-store"
import {
  getSessionIndexing,
  getSessionIndexingRequest,
  moveSessionIndexing,
  setSessionIndexing as writeSessionIndexing,
  type SessionIndexingSelections,
} from "./session-indexing-state"
import {
  getSubagentModel,
  getSubagentRequest,
  moveSubagentModel,
  setSubagentModel as writeSubagentModel,
  type SubagentSelections,
} from "./session-subagent-model"

interface ScopedStore {
  sessions: Record<string, SessionInfo>
  indexingSelections: SessionIndexingSelections
  subagentSelections: SubagentSelections
}

export function createSessionScopedOverrides<T extends ScopedStore>(input: {
  store: T
  setStore: SetStoreFunction<T>
  currentSessionID: () => string | undefined
  isDraftScope: (id: string) => boolean
  postMessage: (msg: WebviewMessage) => void
}) {
  const scopeOf = (sessionID?: string) => sessionID ?? input.currentSessionID() ?? COMPOSER

  const sessionIndexing = (sessionID?: string): SessionIndexingOverride | null =>
    getSessionIndexing(input.store.indexingSelections, input.store.sessions, scopeOf(sessionID))

  const indexingRequest = (sessionID?: string) =>
    getSessionIndexingRequest(input.store.indexingSelections, scopeOf(sessionID))

  const setSessionIndexing = (override: SessionIndexingOverride | null, sessionID?: string) => {
    const id = scopeOf(sessionID)
    input.setStore(
      "indexingSelections" as never,
      writeSessionIndexing(input.store.indexingSelections, id, override) as never,
    )
    if (input.isDraftScope(id) || id.startsWith("cloud:")) return
    input.postMessage({ type: "setSessionIndexing", sessionID: id, indexing: override })
  }

  const subagentModel = (sessionID?: string): ModelSelection | null =>
    getSubagentModel(input.store.subagentSelections, input.store.sessions, scopeOf(sessionID))

  const subagentRequest = (sessionID?: string) =>
    getSubagentRequest(input.store.subagentSelections, scopeOf(sessionID))

  const selectSubagentModel = (providerID: string, modelID: string, sessionID?: string) => {
    const id = scopeOf(sessionID)
    const model = providerID && modelID ? { providerID, modelID } : null
    input.setStore(
      "subagentSelections" as never,
      writeSubagentModel(input.store.subagentSelections, id, model) as never,
    )
    if (input.isDraftScope(id) || id.startsWith("cloud:")) return
    input.postMessage({ type: "setSessionSubagentModel", sessionID: id, model })
  }

  const move = (from: string, to: string) => {
    input.setStore(
      "indexingSelections" as never,
      moveSessionIndexing(input.store.indexingSelections, from, to) as never,
    )
    input.setStore(
      "subagentSelections" as never,
      moveSubagentModel(input.store.subagentSelections, from, to) as never,
    )
  }

  const drop = (id: string) => {
    input.setStore(
      produce((s) => {
        delete s.indexingSelections[id]
        delete s.subagentSelections[id]
      }),
    )
  }

  const onSessionUpdated = (session: SessionUpdate) => {
    if (session.indexing !== undefined) {
      input.setStore(
        produce((s) => {
          delete s.indexingSelections[session.id]
        }),
      )
    }
    if (session.subagentModel !== undefined) {
      input.setStore(
        produce((s) => {
          delete s.subagentSelections[session.id]
        }),
      )
    }
  }

  return {
    sessionIndexing,
    indexingRequest,
    setSessionIndexing,
    subagentModel,
    subagentRequest,
    selectSubagentModel,
    move,
    drop,
    onSessionUpdated,
  }
}
