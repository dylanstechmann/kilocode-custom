import { afterEach, describe, expect, test } from "bun:test"
import * as vscode from "vscode"
import type { KiloClient } from "@kilocode/sdk/v2/client"
import { KiloConnectionService } from "../../src/services/cli-backend"
import { BrowserAutomationService } from "../../src/services/browser-automation/browser-automation-service"
import { MarketplaceNotifier } from "../../src/services/marketplace/notifier"
import { handleFileSearch } from "../../src/kilo-provider/file-search"
import { fetchSnapshot } from "../../src/kilo-provider/config-snapshot"
import { slimPart } from "../../src/kilo-provider/slim-metadata"
import { KiloProvider } from "../../src/KiloProvider"

describe("Phase 1/2 VS Code performance & reliability regressions", () => {
  const descriptors = Object.getOwnPropertyDescriptors(vscode.workspace)

  afterEach(() => {
    for (const key of Object.getOwnPropertyNames(vscode.workspace)) {
      if (!(key in descriptors)) Reflect.deleteProperty(vscode.workspace, key)
    }
    Object.defineProperties(vscode.workspace, descriptors)
  })

  test("BrowserAutomationService skips duplicate kilo-playwright when playwright MCP is already connected", async () => {
    Object.defineProperty(vscode.workspace, "workspaceFolders", {
      configurable: true,
      value: [{ uri: vscode.Uri.file("/repo"), name: "repo", index: 0 }],
    })
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: true })
    vscode.workspace.getConfiguration = (() => ({
      get: (key: string, fallback: unknown) => (key === "enabled" ? true : fallback),
    })) as typeof vscode.workspace.getConfiguration

    const additions: string[] = []
    const client = {
      mcp: {
        status: async () => ({ data: { playwright: { status: "connected" } } }),
        add: async ({ name }: { name: string }) => {
          additions.push(name)
          return { data: { [name]: { status: "connected" } } }
        },
        disconnect: async () => {},
      },
    } as unknown as KiloClient

    const connection = {
      onEvent: () => () => {},
      getClient: () => client,
    } as unknown as KiloConnectionService

    const service = new BrowserAutomationService(connection)
    try {
      await service.reregisterIfEnabled()
      await service.ready("/repo")
      expect(additions).toEqual([])
    } finally {
      service.dispose()
    }
  })

  test("BrowserAutomationService skips respawning kilo-playwright when already connected on reconnect", async () => {
    Object.defineProperty(vscode.workspace, "workspaceFolders", {
      configurable: true,
      value: [{ uri: vscode.Uri.file("/repo"), name: "repo", index: 0 }],
    })
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: true })
    vscode.workspace.getConfiguration = (() => ({
      get: (key: string, fallback: unknown) => (key === "enabled" ? true : fallback),
    })) as typeof vscode.workspace.getConfiguration

    const additions: string[] = []
    const client = {
      mcp: {
        status: async () => ({ data: { "kilo-playwright": { status: "connected" } } }),
        add: async ({ name }: { name: string }) => {
          additions.push(name)
          return { data: { [name]: { status: "connected" } } }
        },
        disconnect: async () => {},
      },
    } as unknown as KiloClient

    const connection = {
      onEvent: () => () => {},
      getClient: () => client,
    } as unknown as KiloConnectionService

    const service = new BrowserAutomationService(connection)
    try {
      await service.reregisterIfEnabled()
      expect(additions).toEqual([])
    } finally {
      service.dispose()
    }
  })

  test("MarketplaceNotifier does not cold-spawn backend when disconnected", async () => {
    const ext = vscode.extensions as unknown as Record<string, unknown>
    const origExtOnChange = ext.onDidChange
    const origCreate = vscode.workspace.onDidCreateFiles
    const origFolders = vscode.workspace.onDidChangeWorkspaceFolders
    ext.onDidChange = () => ({ dispose() {} })
    Object.defineProperty(vscode.workspace, "onDidCreateFiles", {
      configurable: true,
      value: () => ({ dispose() {} }),
    })
    Object.defineProperty(vscode.workspace, "onDidChangeWorkspaceFolders", {
      configurable: true,
      value: () => ({ dispose() {} }),
    })

    let getClientAsyncCalled = false
    const stateListeners = new Set<(state: string) => void>()
    const connection = {
      getConnectionState: () => "disconnected",
      onStateChange: (cb: (state: string) => void) => {
        stateListeners.add(cb)
        return () => stateListeners.delete(cb)
      },
      getClientAsync: async () => {
        getClientAsyncCalled = true
        throw new Error("should not cold-spawn")
      },
    } as unknown as KiloConnectionService

    const context = {
      globalState: { get: () => [], update: async () => {} },
      globalStorageUri: vscode.Uri.file("/tmp"),
    } as unknown as vscode.ExtensionContext

    const notifier = new MarketplaceNotifier(
      connection,
      context,
      () => {},
      () => {},
    )
    try {
      notifier.start()
      expect(stateListeners.size).toBe(1)
      expect(getClientAsyncCalled).toBe(false)
    } finally {
      notifier.dispose()
      if (origExtOnChange === undefined) delete ext.onDidChange
      else ext.onDidChange = origExtOnChange
      Object.defineProperty(vscode.workspace, "onDidCreateFiles", { configurable: true, value: origCreate })
      Object.defineProperty(vscode.workspace, "onDidChangeWorkspaceFolders", { configurable: true, value: origFolders })
    }
  })

  test("handleFileSearch marks failed: true when backend file search rejects and omits failed when empty succeeds", async () => {
    const failedPosted: Array<Record<string, unknown>> = []
    const failingClient = {
      find: {
        files: async () => {
          throw new Error("500 internal error")
        },
      },
    } as unknown as KiloClient

    await handleFileSearch({
      client: failingClient,
      message: { query: "foo", requestId: "req-fail" },
      dir: () => "/repo",
      open: async () => new Set(),
      post: (msg) => failedPosted.push(msg as Record<string, unknown>),
    })
    expect(failedPosted[0]?.failed).toBe(true)

    const okPosted: Array<Record<string, unknown>> = []
    const okClient = {
      find: {
        files: async () => ({ data: [] }),
      },
    } as unknown as KiloClient

    await handleFileSearch({
      client: okClient,
      message: { query: "foo", requestId: "req-ok" },
      dir: () => "/repo",
      open: async () => new Set(),
      post: (msg) => okPosted.push(msg as Record<string, unknown>),
    })
    expect(okPosted[0]?.failed).toBeUndefined()
  })

  test("slimPart caps oversized output on MCP/unknown tools while preserving small unknown tools by reference", () => {
    const small = {
      type: "tool",
      tool: "mcp_playwright_snapshot",
      state: { status: "completed", output: "small output", metadata: { ok: true } },
    }
    expect(slimPart(small)).toBe(small)

    const huge = {
      type: "tool",
      tool: "mcp_playwright_snapshot",
      state: { status: "completed", output: "X".repeat(60_000), metadata: { ok: true } },
    }
    const slimmed = slimPart(huge)
    expect(slimmed).not.toBe(huge)
    expect(slimmed.state.output.length).toBeLessThan(12_000)
  })

  test("KiloConnectionService health poll tolerates 2 transient failures before forcing SSE reconnect", async () => {
    const service = new KiloConnectionService({} as any)
    let reconnects = 0
    let healthy = false
    const origSetInterval = globalThis.setInterval
    let pollFn: (() => Promise<void>) | undefined

    globalThis.setInterval = ((fn: () => Promise<void>) => {
      pollFn = fn
      return { unref() {} } as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval

    try {
      ;(service as any).state = "connected"
      ;(service as any).sseClient = {
        reconnect: () => {
          reconnects++
        },
        disconnect: () => {},
        dispose: () => {},
      }
      ;(service as any).checkHealth = async () => healthy
      ;(service as any).startHealthPoll("http://127.0.0.1:4096", "pw")
      expect(pollFn).toBeDefined()

      // 2 transient failures -> tolerated
      await pollFn!()
      await pollFn!()
      expect(reconnects).toBe(0)

      // 1 healthy response -> resets consecutive failure count
      healthy = true
      await pollFn!()
      expect(reconnects).toBe(0)

      // 3 consecutive failures -> triggers SSE reconnect
      healthy = false
      await pollFn!()
      await pollFn!()
      expect(reconnects).toBe(0)
      await pollFn!()
      expect(reconnects).toBe(1)
    } finally {
      globalThis.setInterval = origSetInterval
      service.dispose()
    }
  })

  test("fetchSnapshot rejects cleanly without leaking unhandled rejections on partial clients", async () => {
    const partial = { config: {} } as unknown as KiloClient
    const settings = () => ({
      maxCost: 0,
      languageCommitMessage: "",
      claudeMigration: false,
      "agentManager.autoBranchNaming": false,
      "agentManager.branchPrefix": "",
      "agentManager.worktreePool": false,
    })
    await expect(fetchSnapshot(partial, "/repo", settings)).rejects.toThrow()
  })

  test("BrowserAutomationService disconnects duplicate kilo-playwright when another Playwright MCP is connected and ready() succeeds on race", async () => {
    Object.defineProperty(vscode.workspace, "workspaceFolders", {
      configurable: true,
      value: [{ uri: vscode.Uri.file("/repo"), name: "repo", index: 0 }],
    })
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: true })
    vscode.workspace.getConfiguration = (() => ({
      get: (key: string, fallback: unknown) => (key === "enabled" ? true : fallback),
    })) as typeof vscode.workspace.getConfiguration

    const disconnected: string[] = []
    let statusCalls = 0
    const client = {
      mcp: {
        status: async () => {
          statusCalls++
          // Call 1 (reregisterIfEnabled): both playwright and kilo-playwright connected -> must disconnect kilo-playwright
          if (statusCalls === 1) {
            return { data: { playwright: { status: "connected" }, "kilo-playwright": { status: "connected" } } }
          }
          // Call 2 (ready initial status): neither connected yet; Call 3 (register inside ready): playwright now connected
          if (statusCalls === 2) return { data: {} }
          return { data: { playwright: { status: "connected" } } }
        },
        add: async () => {
          throw new Error("should not add kilo-playwright when another playwright is connected")
        },
        disconnect: async ({ name }: { name: string }) => {
          disconnected.push(name)
        },
      },
    } as unknown as KiloClient

    const connection = {
      onEvent: () => () => {},
      getClient: () => client,
    } as unknown as KiloConnectionService

    const service = new BrowserAutomationService(connection)
    try {
      await service.reregisterIfEnabled()
      expect(disconnected).toEqual(["kilo-playwright"])
      // Must NOT throw when another Playwright MCP becomes connected between ready()'s status and register()!
      await service.ready("/repo")
    } finally {
      service.dispose()
    }
  })

  test("handleFileSearch marks failed: true on half-failure so empty results are not negative-cached", async () => {
    const posted: Array<Record<string, unknown>> = []
    const halfFailingClient = {
      find: {
        files: async ({ type }: { type: string }) => {
          if (type === "file") throw new Error("500 file search failed")
          return { data: [] }
        },
      },
    } as unknown as KiloClient

    await handleFileSearch({
      client: halfFailingClient,
      message: { query: "foo", requestId: "req-half" },
      dir: () => "/repo",
      open: async () => new Set(),
      post: (msg) => posted.push(msg as Record<string, unknown>),
    })
    expect(posted[0]?.failed).toBe(true)
  })

  test("KiloProvider SSE reconnect recovers cleared configBindings, unhydrated Tier-2 data, providersRetry after error, and active session messages", async () => {
    let stateCb: ((state: string, error?: string) => Promise<void>) | undefined
    const client = {
      kilo: {
        profile: async () => ({ data: null }),
        notifications: async () => ({ data: [] }),
      },
      session: {
        status: async () => ({ data: {} }),
        wakeups: async () => ({ data: {} }),
      },
    } as unknown as KiloClient
    const connection = {
      connect: async () => {},
      getClient: () => client,
      getServerInfo: () => ({ port: 4096 }),
      getServerConfig: () => ({ baseUrl: "http://127.0.0.1:4096", password: "pw" }),
      getConnectionState: () => "connected",
      getConnectionError: () => undefined,
      onEventFiltered: () => () => {},
      onStateChange: (cb: (state: string, error?: string) => Promise<void>) => {
        stateCb = cb
        return () => {}
      },
      onNotificationDismissed: () => () => {},
      onLanguageChanged: () => () => {},
      onProfileChanged: () => () => {},
      onEnrollmentChanged: () => () => {},
      onFavoritesChanged: () => () => {},
      onModelSelectorExpandedChanged: () => () => {},
      onClearPendingPrompts: () => () => {},
      registerDirectoryProvider: () => () => {},
    } as unknown as KiloConnectionService

    const provider = new KiloProvider({} as never, connection)
    const internal = provider as any
    const calls: string[] = []
    internal.isWebviewReady = true
    internal.currentSession = { id: "ses_active", directory: "/repo" }
    internal.fetchAndSendConfig = async () => {
      calls.push("config")
    }
    internal.fetchAndSendAgents = async () => {
      calls.push("agents")
    }
    internal.fetchAndSendSkills = async () => {
      calls.push("skills")
    }
    internal.fetchAndSendCommands = async () => {
      calls.push("commands")
    }
    internal.fetchAndSendMcpStatus = async () => {
      calls.push("mcpStatus")
      return true
    }
    internal.fetchAndSendProviders = async () => {
      calls.push("providers")
    }
    internal.fetchAndSendIndexingStatus = async () => {
      calls.push("indexing")
    }
    internal.fetchAndSendNotifications = async () => {}
    internal.memory = { fetch: async () => {} }
    internal.refreshGitStatus = async () => {}
    internal.checkConfigWarnings = async () => {}
    internal.syncWebviewState = async () => {}
    internal.flushPendingSessionRefresh = async () => {}
    internal.recoverPendingPrompts = () => {}
    internal.seedSessionStatusMap = async () => {}
    internal.handleLoadMessages = async (sid: string, opts: { mode?: string }) => {
      calls.push(`messages:${sid}:${opts?.mode}`)
    }
    provider.postMessage = () => {}

    await internal.initializeConnection()
    expect(stateCb).toBeDefined()
    calls.length = 0

    // Simulate transient SSE disconnect followed by reconnect with unhydrated caches & providersRetry
    internal.providersRetry = true
    internal.cachedConfigMessage = { type: "configLoaded" }
    internal.cachedAgentsMessage = null
    internal.cachedSkillsMessage = null
    internal.cachedCommandsMessage = null
    internal.cachedMcpStatusMessage = null

    await stateCb!("connecting")
    await stateCb!("connected")
    await new Promise((r) => setTimeout(r, 10))

    expect(calls).toContain("config")
    expect(calls).toContain("agents")
    expect(calls).toContain("skills")
    expect(calls).toContain("commands")
    expect(calls).toContain("mcpStatus")
    expect(calls).toContain("providers")
    expect(calls).toContain("messages:ses_active:reconcile")
  })

  test("KiloProvider connectMcp posts terminal mcpStatusLoaded even when both connect and status fail", async () => {
    const posted: Array<Record<string, unknown>> = []
    const failingClient = {
      mcp: {
        connect: async () => {
          throw new Error("connect failed")
        },
        status: async () => {
          throw new Error("status failed")
        },
      },
    } as unknown as KiloClient

    const connection = {
      getClient: () => failingClient,
    } as unknown as KiloConnectionService

    const provider = new KiloProvider({} as never, connection)
    const internal = provider as any
    internal.getWorkspaceDirectory = () => "/repo"
    provider.postMessage = (msg) => posted.push(msg as Record<string, unknown>)

    await internal.handleMcpMessage({ type: "connectMcp", name: "broken-mcp" })
    expect(posted.some((m) => m.type === "mcpStatusLoaded")).toBe(true)
  })

  test("KiloProvider vector DB mutation supersedes an in-flight poll response", async () => {
    const posted: Array<Record<string, unknown>> = []
    const pollGate = Promise.withResolvers<Response>()
    const origFetch = globalThis.fetch
    let fetchCount = 0
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCount++
      if ((init?.method ?? "GET") === "GET") return pollGate.promise
      return new Response(
        JSON.stringify({ ok: true, message: "Created", databases: [{ id: "db-new", kind: "unit", diskBytes: 10 }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch

    try {
      const connection = {
        getClient: () => ({}),
        getServerConfig: () => ({ baseUrl: "http://127.0.0.1:4096", password: "pw" }),
      } as unknown as KiloConnectionService
      const provider = new KiloProvider({} as never, connection)
      const internal = provider as any
      internal.resolveVectorDbRoot = async () => ({ baseUrl: "http://127.0.0.1:4096", auth: "abc", root: "/repo" })
      provider.postMessage = (msg) => posted.push(msg as Record<string, unknown>)

      // Start poll first (stays in flight)
      const poll = internal.handleRequestVectorDatabases()
      await Promise.resolve()
      // Start mutation while poll is still in flight
      const create = internal.handleCreateVectorDatabase({ includePaths: ["src"] })
      await create
      // Stale poll resolves AFTER mutation started -> must be discarded!
      pollGate.resolve(
        new Response(
          JSON.stringify({ workspacePath: "/repo", lancedbDirectory: "/db", totalDiskBytes: 0, databases: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      await poll

      expect(fetchCount).toBe(2)
      const loaded = posted.filter((m) => m.type === "vectorDatabasesLoaded")
      expect(loaded).toHaveLength(1)
      expect((loaded[0]?.databases as Array<{ id: string }>)[0]?.id).toBe("db-new")
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
