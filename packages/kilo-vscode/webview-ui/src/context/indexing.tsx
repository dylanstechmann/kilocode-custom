import { createContext, useContext, createMemo, createSignal, onCleanup, createEffect } from "solid-js"
import type { ParentComponent, Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { useVSCode } from "./vscode"
import type { ExtensionMessage, IndexingStatus } from "../types/messages"
import { applyIndexingStatusMessage, formatIndexingLabel, indexingTone } from "./indexing-utils"
import { useConfig } from "./config"

interface IndexingContextValue {
  status: Accessor<IndexingStatus>
  statusFor: (sessionID?: string) => IndexingStatus
  loading: Accessor<boolean>
  label: Accessor<string>
  tone: Accessor<"muted" | "warning" | "success" | "error">
  subfolders: Accessor<string[]>
  workspaceRoot: Accessor<string>
  refreshSubfolders: () => void
  requestStatus: (sessionID?: string) => void
  rescan: (sessionID?: string) => void
}

const initial: IndexingStatus = {
  state: "Disabled",
  message: "Indexing disabled.",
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
  const [loading, setLoading] = createSignal(true)
  const [subfolders, setSubfolders] = createSignal<string[]>([])
  const [workspaceRoot, setWorkspaceRoot] = createSignal("")
  let activeRequestedSessionID: string | undefined

  const unsubscribe = vscode.onMessage((message: ExtensionMessage) => {
    if (message.type === "workspaceSubfoldersLoaded") {
      setSubfolders(message.folders)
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
    if (message.type === "indexingStatusLoaded" && message.sessionID) {
      setSessionStatuses(message.sessionID, message.status)
      if (!activeRequestedSessionID || activeRequestedSessionID === message.sessionID) {
        setStatus(message.status)
        setLoading(false)
      }
      return
    }
    applyIndexingStatusMessage(message, setStatus, setLoading)
  })

  onCleanup(unsubscribe)

  createEffect(() => {
    if (!features().indexing) {
      setStatus(initial)
      setLoading(false)
      return
    }

    setLoading(true)
    let retries = 0
    const maxRetries = 5
    const retryMs = 500

    vscode.postMessage({ type: "requestIndexingStatus" })

    const retryTimer = setInterval(() => {
      retries++
      if (!loading() || retries >= maxRetries) {
        clearInterval(retryTimer)
        return
      }
      vscode.postMessage({ type: "requestIndexingStatus" })
    }, retryMs)

    onCleanup(() => clearInterval(retryTimer))
  })

  const refreshSubfolders = () => {
    vscode.postMessage({ type: "listWorkspaceSubfolders" })
  }

  const requestStatus = (sessionID?: string) => {
    if (!features().indexing) return
    activeRequestedSessionID = sessionID
    vscode.postMessage({ type: "requestIndexingStatus", ...(sessionID ? { sessionID } : {}) })
  }

  const rescan = (sessionID?: string) => {
    vscode.postMessage({ type: "rescanSessionIndexing", ...(sessionID ? { sessionID } : {}) })
  }

  const statusFor = (sessionID?: string): IndexingStatus => {
    if (sessionID && sessionStatuses[sessionID]) return sessionStatuses[sessionID]
    return status()
  }

  const value: IndexingContextValue = {
    status,
    statusFor,
    loading,
    label: createMemo(() => formatIndexingLabel(status())),
    tone: createMemo(() => indexingTone(status())),
    subfolders,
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
