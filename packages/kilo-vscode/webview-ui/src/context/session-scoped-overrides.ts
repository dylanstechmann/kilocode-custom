import { produce, type SetStoreFunction } from "solid-js/store"
import type {
  ModelSelection,
  SessionIndexingOverride,
  SessionInfo,
  SessionTabSettings,
  SessionUpdate,
  WebviewMessage,
} from "../types/messages"
import { plainClone } from "../utils/plain-clone"
import { COMPOSER } from "./session-model-store"
import {
  getSessionIndexing,
  getSessionIndexingRequest,
  type SessionIndexingSelections,
} from "./session-indexing-state"
import {
  getSubagentModel,
  getSubagentRequest,
  type SubagentSelections,
} from "./session-subagent-model"
import {
  getTabSettings,
  getTabSettingsRequest,
  type TabSettingsSelections,
} from "./session-tab-settings-state"

interface ScopedStore {
  sessions: Record<string, SessionInfo>
  indexingSelections: SessionIndexingSelections
  subagentSelections: SubagentSelections
  tabSettingsSelections: TabSettingsSelections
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

  const indexingRequest = (sessionID?: string) => {
    const value = getSessionIndexingRequest(input.store.indexingSelections, scopeOf(sessionID))
    return value === undefined ? undefined : plainClone(value)
  }

  const setSessionIndexing = (override: SessionIndexingOverride | null, sessionID?: string) => {
    const id = scopeOf(sessionID)
    const next = override === null ? null : plainClone(override)
    input.setStore(
      produce((s) => {
        s.indexingSelections[id] = next
      }),
    )
    if (input.isDraftScope(id) || id.startsWith("cloud:")) return
    input.postMessage({ type: "setSessionIndexing", sessionID: id, indexing: next })
  }

  const subagentModel = (sessionID?: string): ModelSelection | null =>
    getSubagentModel(input.store.subagentSelections, input.store.sessions, scopeOf(sessionID))

  const subagentRequest = (sessionID?: string) => {
    const value = getSubagentRequest(input.store.subagentSelections, scopeOf(sessionID))
    return value === undefined ? undefined : plainClone(value)
  }

  const selectSubagentModel = (providerID: string, modelID: string, sessionID?: string) => {
    const id = scopeOf(sessionID)
    const model = providerID && modelID ? { providerID, modelID } : null
    input.setStore(
      produce((s) => {
        s.subagentSelections[id] = model
      }),
    )
    if (input.isDraftScope(id) || id.startsWith("cloud:")) return
    input.postMessage({ type: "setSessionSubagentModel", sessionID: id, model })
  }

  const tabSettings = (sessionID?: string): SessionTabSettings | null =>
    getTabSettings(input.store.tabSettingsSelections, input.store.sessions, scopeOf(sessionID))

  const tabSettingsRequest = (sessionID?: string) => {
    const value = getTabSettingsRequest(input.store.tabSettingsSelections, scopeOf(sessionID))
    return value === undefined ? undefined : plainClone(value)
  }

  const setTabSettings = (settings: SessionTabSettings | null, sessionID?: string) => {
    const id = scopeOf(sessionID)
    const next = settings === null ? null : plainClone(settings)
    input.setStore(
      produce((s) => {
        s.tabSettingsSelections[id] = next
      }),
    )
    if (input.isDraftScope(id) || id.startsWith("cloud:")) return
    input.postMessage({ type: "setSessionTabSettings", sessionID: id, tabSettings: next })
  }

  const move = (from: string, to: string) => {
    if (from === to) return
    input.setStore(
      produce((s) => {
        if (Object.prototype.hasOwnProperty.call(s.indexingSelections, from)) {
          s.indexingSelections[to] = plainClone(s.indexingSelections[from] ?? null)
          delete s.indexingSelections[from]
        }
        if (Object.prototype.hasOwnProperty.call(s.subagentSelections, from)) {
          s.subagentSelections[to] = plainClone(s.subagentSelections[from] ?? null)
          delete s.subagentSelections[from]
        }
        if (Object.prototype.hasOwnProperty.call(s.tabSettingsSelections, from)) {
          s.tabSettingsSelections[to] = plainClone(s.tabSettingsSelections[from] ?? null)
          delete s.tabSettingsSelections[from]
        }
      }),
    )
  }

  const drop = (id: string) => {
    input.setStore(
      produce((s) => {
        delete s.indexingSelections[id]
        delete s.subagentSelections[id]
        delete s.tabSettingsSelections[id]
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
    if (session.tabSettings !== undefined) {
      input.setStore(
        produce((s) => {
          delete s.tabSettingsSelections[session.id]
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
    tabSettings,
    tabSettingsRequest,
    setTabSettings,
    move,
    drop,
    onSessionUpdated,
  }
}
