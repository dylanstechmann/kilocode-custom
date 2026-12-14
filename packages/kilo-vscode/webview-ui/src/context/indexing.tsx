import { createContext, useContext, createMemo, createSignal, onCleanup, createEffect } from "solid-js"
import type { ParentComponent, Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { useVSCode } from "./vscode"
import type { ExtensionMessage, IndexingStatus, SessionIndexingOverride } from "../types/messages"
import { applyIndexingStatusMessage, formatIndexingLabel, indexingTone } from "./indexing-utils"
import { useConfig } from "./config"

interface IndexingContextValue {
  status: Accessor<IndexingStatus>
  statusFor: (sessionID?: string) => IndexingStatus
  loading: Accessor<boolean>
  label: Accessor<string>
  tone: Accessor<"muted" | "warning" | "success" | "error">
  subfolders: Accessor<string[]>
  subfoldersLoaded: Accessor<boolean>
  workspaceRoot: Accessor<string>
  refreshSubfolders: (sessionID?: string | null) => void
  requestStatus: (
    sessionID?: string,
    indexingOverride?: SessionIndexingOverride | null,
    draftKey?: string,
  ) => void
  rescan: (
    sessionID?: string,
    indexingOverride?: SessionIndexingOverride | null,
    draftKey?: string,
  ) => void
}

const initial: IndexingStatus = {
  state: "Disabled",
  message: "Indexing disabled for this tab.",
  processedFiles: 0,
  totalFiles: 0,
  percent: 0,
}

export { formatIndexingLabel, indexingTone } from "./indexing-utils"

const IndexingContext = createContext<IndexingContextValue>()

export const IndexingProvider: ParentComponent = (props) => {
  const vscode = useVSCode()
  const { features, settings } = useConfig()
  const [status, setStatus] = createSignal<IndexingStatus>(initial)
  const [sessionStatuses, setSessionStatuses] = createStore<Record<string, IndexingStatus>>({})
  const [loading, setLoading] = createSignal(false)
  const [subfolders, setSubfolders] = createSignal<string[]>([])
  const [subfoldersLoaded, setSubfoldersLoaded] = createSignal(false)
  const [workspaceRoot, setWorkspaceRoot] = createSignal("")

  const unsubscribe = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type === "workspaceDirectoryChanged") {
      if (message.directory !== workspaceRoot()) {
        setSubfolders([])
        setSubfoldersLoaded(false)
        setWorkspaceRoot(message.directory)
      }
      return
    }
    if (message.type === "workspaceSubfoldersLoaded") {
      setSubfolders(message.folders)
      setSubfoldersLoaded(true)
      setWorkspaceRoot(message.root)
      return
    }
    if (
      message.type === "indexingStatusLoaded" &&
      message.projectId &&
      message.projectId !== settings()["indexing.projectId"]
    ) {
      return
    }
    if (message.type === "indexingStatusLoaded" && message.clearSessionID) {
      setSessionStatuses(message.clearSessionID, undefined as unknown as IndexingStatus)
    }
    if (message.type === "indexingStatusLoaded" && message.sessionID) {
      setSessionStatuses(message.sessionID, message.status)
      setLoading(false)
      return
    }
    applyIndexingStatusMessage(message, setStatus, setLoading)
  })

  onCleanup(unsubscribe)

  // Indexing is strictly opt-in per tab; do not trigger global workspace-wide status
  // or consent synchronization automatically on window load.
  createEffect(() => {
    if (!features().indexing) {
      setStatus(initial)
      setLoading(false)
    }
  })

  const refreshSubfolders = (sessionID?: string | null) => {
    vscode.postMessage({
      type: "listWorkspaceSubfolders",
      ...(sessionID !== undefined ? { sessionID } : {}),
    })
  }

  const requestStatus = (
    sessionID?: string,
    indexingOverride?: SessionIndexingOverride | null,
    draftKey?: string,
  ) => {
    if (!features().indexing) return
    vscode.postMessage({
      type: "requestIndexingStatus",
      ...(sessionID ? { sessionID } : {}),
      ...(indexingOverride !== undefined ? { indexingOverride } : {}),
      ...(draftKey ? { draftKey } : {}),
    })
  }

  const rescan = (
    sessionID?: string,
    indexingOverride?: SessionIndexingOverride | null,
    draftKey?: string,
  ) => {
    vscode.postMessage({
      type: "rescanSessionIndexing",
      ...(sessionID ? { sessionID } : {}),
      ...(indexingOverride !== undefined ? { indexingOverride } : {}),
      ...(draftKey ? { draftKey } : {}),
    })
  }

  const statusFor = (sessionID?: string): IndexingStatus => {
    if (sessionID) return sessionStatuses[sessionID] ?? initial
    return status()
  }

  const value: IndexingContextValue = {
    status,
    statusFor,
    loading,
    label: createMemo(() => formatIndexingLabel(status())),
    tone: createMemo(() => indexingTone(status())),
    subfolders,
    subfoldersLoaded,
    workspaceRoot,
    refreshSubfolders,
    requestStatus,
    rescan,
  }

  return <IndexingContext.Provider value={value}>{props.children}</IndexingContext.Provider>
}

export function useIndexing(): IndexingContextValue {
  const context = useContext(IndexingContext)
  if (!context) {
    throw new Error("useIndexing must be used within an IndexingProvider")
  }
  return context
}
