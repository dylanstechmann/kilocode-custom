import { describe, expect, it, spyOn } from "bun:test"
import * as vscode from "vscode"
import type { KiloClient } from "@kilocode/sdk/v2/client"

// vscode mock comes from tests/setup/vscode-mock.ts preload.
const { KiloProvider } = await import("../../src/KiloProvider")

type Calls = {
  fork: Array<{ input: Record<string, unknown>; options?: unknown }>
  update: Array<{ input: Record<string, unknown>; options?: unknown }>
  promptAsync: Array<{ input: Record<string, unknown>; options?: unknown }>
  list: Array<{ input: Record<string, unknown>; options?: unknown }>
  delete: Array<{ input: Record<string, unknown>; options?: unknown }>
  command: unknown[]
  abort: unknown[]
}

function session(id: string, updated: number, metadata?: Record<string, unknown>) {
  return {
    id,
    slug: id,
    projectID: "prj-main",
    directory: "/repo",
    title: `Session ${id}`,
    version: "1",
    time: { created: 1, updated },
    ...(metadata !== undefined ? { metadata } : {}),
  }
}

function makeFixture(options?: {
  forkError?: Error
  promptError?: Error
  updateError?: Error
  listError?: Error
  listData?: ReturnType<typeof session>[]
}) {
  const calls: Calls = { fork: [], update: [], promptAsync: [], list: [], delete: [], command: [], abort: [] }
  const client = {
    session: {
      fork: async (input: Record<string, unknown>, opts?: unknown) => {
        calls.fork.push({ input, options: opts })
        if (options?.forkError) throw options.forkError
        return {
          data: session("ses_btw", 20, {
            orgId: "org-1",
            "kilo.goal": { text: "Finish main task", status: "active" },
            keep: { nested: true },
          }),
        }
      },
      update: async (input: Record<string, unknown>, opts?: unknown) => {
        calls.update.push({ input, options: opts })
        if (options?.updateError) throw options.updateError
        return { data: session(String(input.sessionID), 21, input.metadata as Record<string, unknown>) }
      },
      promptAsync: async (input: Record<string, unknown>, opts?: unknown) => {
        calls.promptAsync.push({ input, options: opts })
        if (options?.promptError) throw options.promptError
        return { data: undefined }
      },
      list: async (input: Record<string, unknown>, opts?: unknown) => {
        calls.list.push({ input, options: opts })
        if (options?.listError) throw options.listError
        return { data: options?.listData ?? [] }
      },
      delete: async (input: Record<string, unknown>, opts?: unknown) => {
        calls.delete.push({ input, options: opts })
        return { data: true }
      },
      command: async (input: unknown) => {
        calls.command.push(input)
        return { data: {} }
      },
      abort: async (input: unknown) => {
        calls.abort.push(input)
        return { data: true }
      },
    },
  } as unknown as KiloClient

  const posted: unknown[] = []
  const connection = {
    getClient: () => client,
    sandboxPreference: undefined,
    getConnectionState: () => "connected",
    getServerInfo: () => ({ port: 1 }),
    onSessionAcknowledged: () => () => {},
    unregisterVisible: () => {},
    unregisterAttached: () => {},
  }
  const provider = new KiloProvider({} as never, connection as never, undefined, {
    rootDirectory: () => "/repo",
  })
  const internal = provider as unknown as {
    connectionState: string
    initConnectionPromise: Promise<void> | null
    currentSession: ReturnType<typeof session> | null
    handleSendBtw: (sessionID: string | undefined, text: string) => Promise<void>
  }
  internal.connectionState = "connected"
  internal.initConnectionPromise = Promise.resolve()
  internal.currentSession = session("ses_main", 10, { orgId: "org-1" })
  provider.postMessage = (message) => void posted.push(message)
  return { provider, internal, calls, posted }
}

describe("KiloProvider /btw handler", () => {
  it("forks, strips kilo.goal, tags kilo.btw, opens the viewer, and prompts the fork with ask without touching main", async () => {
    const f = makeFixture()
    const execute = spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
    execute.mockClear()
    try {
      await f.internal.handleSendBtw("ses_main", "  What does this function do?  ")

      expect(f.calls.fork).toHaveLength(1)
      expect(f.calls.fork[0]!.input).toEqual({ sessionID: "ses_main", directory: "/repo" })
      expect(f.calls.fork[0]!.input).not.toHaveProperty("messageID")
      expect(f.calls.fork[0]!.options).toEqual({ throwOnError: true })

      expect(f.calls.update).toHaveLength(1)
      const update = f.calls.update[0]!.input
      expect(update).toMatchObject({
        sessionID: "ses_btw",
        directory: "/repo",
        title: "BTW: What does this function do?",
        metadata: { orgId: "org-1", keep: { nested: true }, "kilo.btw": true },
      })
      expect((update.metadata as Record<string, unknown>)["kilo.goal"]).toBeUndefined()
      expect(f.calls.update[0]!.options).toEqual({ throwOnError: true })

      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledWith(
        "kilo-code.new.openSubAgentViewer",
        "ses_btw",
        "BTW: What does this function do?",
        "/repo",
      )

      expect(f.calls.promptAsync).toHaveLength(1)
      expect(f.calls.promptAsync[0]!.input).toMatchObject({
        sessionID: "ses_btw",
        directory: "/repo",
        agent: "ask",
        parts: [{ type: "text" }],
      })
      const promptInput = f.calls.promptAsync[0]!.input as {
        parts: Array<{ type: string; text: string }>
        model?: unknown
        providerID?: unknown
      }
      expect(promptInput.parts[0]!.text).toContain("read-only")
      expect(promptInput.parts[0]!.text).toContain("where the main task left off")
      expect(promptInput.parts[0]!.text).toContain("spawn subagents")
      expect(promptInput.parts[0]!.text).toContain("What does this function do?")
      expect(promptInput.model).toBeUndefined()
      expect(promptInput.providerID).toBeUndefined()
      expect(f.calls.promptAsync[0]!.options).toEqual({ throwOnError: true })

      expect(f.calls.command).toHaveLength(0)
      expect(f.calls.abort).toHaveLength(0)
      expect(f.internal.currentSession?.id).toBe("ses_main")
      expect(f.posted.some((m) => (m as { type?: string }).type === "sessionStatus")).toBe(false)
      expect(f.posted.some((m) => (m as { type?: string }).type === "sessionCreated")).toBe(false)
      expect(f.posted.some((m) => (m as { type?: string }).type === "sendMessageFailed")).toBe(false)
    } finally {
      execute.mockRestore()
    }
  })

  it("shows an error toast only on fork failure and leaves the main session unchanged", async () => {
    const f = makeFixture({ forkError: new Error("fork failed") })
    const error = spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
    try {
      await f.internal.handleSendBtw("ses_main", "question")
      expect(error).toHaveBeenCalledWith("fork failed")
      expect(f.calls.update).toHaveLength(0)
      expect(f.calls.promptAsync).toHaveLength(0)
      expect(f.calls.delete).toHaveLength(0)
      expect(f.internal.currentSession?.id).toBe("ses_main")
      expect(f.posted).toEqual([])
    } finally {
      error.mockRestore()
    }
  })

  it("shows an error toast if promptAsync fails after the viewer opens", async () => {
    const f = makeFixture({ promptError: new Error("prompt failed") })
    const execute = spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
    const error = spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
    execute.mockClear()
    try {
      await f.internal.handleSendBtw("ses_main", "question")
      expect(execute).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledWith("prompt failed")
      expect(f.calls.delete).toHaveLength(1)
      expect(f.calls.delete[0]!.input).toEqual({ sessionID: "ses_btw", directory: "/repo" })
      expect(f.calls.delete[0]!.options).toEqual({ throwOnError: true })
      expect(f.internal.currentSession?.id).toBe("ses_main")
      expect(f.posted).toEqual([])
    } finally {
      execute.mockRestore()
      error.mockRestore()
    }
  })

  it("empty /btw lists only kilo.btw sessions newest-first and opens the chosen viewer", async () => {
    const f = makeFixture({
      listData: [
        session("old-btw", 10, { "kilo.btw": true }),
        session("other", 99, { other: true }),
        session("new-btw", 30, { "kilo.btw": true, orgId: "org-1" }),
        session("false-btw", 100, { "kilo.btw": false }),
      ],
    })
    const pick = spyOn(vscode.window, "showQuickPick").mockImplementation(((items: unknown) => {
      const list = items as Array<{ label: string; session: { id: string } }>
      expect(list.map((item) => item.session.id)).toEqual(["new-btw", "old-btw"])
      return Promise.resolve(list[0])
    }) as never)
    const execute = spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
    pick.mockClear()
    execute.mockClear()
    try {
      await f.internal.handleSendBtw("ses_main", "")
      expect(f.calls.list).toHaveLength(1)
      expect(f.calls.list[0]!.input).toEqual({ directory: "/repo" })
      expect(f.calls.list[0]!.options).toEqual({ throwOnError: true })
      expect(pick).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledWith("kilo-code.new.openSubAgentViewer", "new-btw", "Session new-btw", "/repo")
      expect(f.internal.currentSession?.id).toBe("ses_main")
    } finally {
      pick.mockRestore()
      execute.mockRestore()
    }
  })

  it("empty /btw shows an information toast when there are no BTW sessions", async () => {
    const f = makeFixture({ listData: [session("main", 1, { orgId: "org-1" })] })
    const pick = spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined)
    const info = spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined)
    pick.mockClear()
    try {
      await f.internal.handleSendBtw("ses_main", "")
      expect(pick).not.toHaveBeenCalled()
      expect(info).toHaveBeenCalledWith("No /btw side questions yet.")
    } finally {
      pick.mockRestore()
      info.mockRestore()
    }
  })

  it("empty /btw errors show a toast and QuickPick cancel does nothing", async () => {
    const failing = makeFixture({ listError: new Error("list failed") })
    const error = spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
    try {
      await failing.internal.handleSendBtw("ses_main", "")
      expect(error).toHaveBeenCalledWith("list failed")
    } finally {
      error.mockRestore()
    }

    const canceled = makeFixture({ listData: [session("btw-1", 1, { "kilo.btw": true })] })
    const pick = spyOn(vscode.window, "showQuickPick").mockResolvedValue(undefined)
    const execute = spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
    const info = spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined)
    const err2 = spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
    execute.mockClear()
    info.mockClear()
    err2.mockClear()
    try {
      await canceled.internal.handleSendBtw("ses_main", "")
      expect(execute).not.toHaveBeenCalled()
      expect(info).not.toHaveBeenCalled()
      expect(err2).not.toHaveBeenCalled()
    } finally {
      pick.mockRestore()
      execute.mockRestore()
      info.mockRestore()
      err2.mockRestore()
    }
  })

  it("deletes the fork and does not open the viewer or prompt when update fails", async () => {
    const f = makeFixture({ updateError: new Error("update failed") })
    const execute = spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
    const error = spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
    execute.mockClear()
    try {
      await f.internal.handleSendBtw("ses_main", "question")
      expect(error).toHaveBeenCalledWith("update failed")
      expect(f.calls.delete).toHaveLength(1)
      expect(f.calls.delete[0]!.input).toEqual({ sessionID: "ses_btw", directory: "/repo" })
      expect(execute).not.toHaveBeenCalled()
      expect(f.calls.promptAsync).toHaveLength(0)
      expect(f.internal.currentSession?.id).toBe("ses_main")
      expect(f.posted).toEqual([])
    } finally {
      execute.mockRestore()
      error.mockRestore()
    }
  })

  it("truncates the /btw title by code points without splitting surrogate pairs", async () => {
    const f = makeFixture()
    const execute = spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined)
    try {
      await f.internal.handleSendBtw("ses_main", `${"a".repeat(59)}😀tail`)
      const title = String(f.calls.update[0]!.input.title)
      expect(title).toBe(`BTW: ${"a".repeat(59)}😀`)
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(title)).toBe(false)
    } finally {
      execute.mockRestore()
    }
  })

  it("routes sendBtw webview messages with the exact sessionID and text", async () => {
    const f = makeFixture()
    const provider = f.provider as unknown as {
      setupWebviewMessageHandler: (webview: unknown) => void
      dispose: () => void
    }
    const listener: { current?: (message: Record<string, unknown>) => Promise<void> } = {}
    provider.setupWebviewMessageHandler({
      onDidReceiveMessage: (handler: NonNullable<typeof listener.current>) => {
        listener.current = handler
        return { dispose: () => {} }
      },
    })
    const handler = spyOn(f.internal, "handleSendBtw").mockResolvedValue(undefined)
    handler.mockClear()
    try {
      await listener.current?.({ type: "sendBtw", sessionID: "ses_target", text: "  exact question  " })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith("ses_target", "  exact question  ")
    } finally {
      handler.mockRestore()
      provider.dispose()
    }
  })
})
