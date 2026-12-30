import { afterEach, describe, expect, test } from "bun:test"
import * as vscode from "vscode"
import type { KiloClient } from "@kilocode/sdk/v2/client"
import { KiloConnectionService } from "../../src/services/cli-backend"
import { BrowserAutomationService } from "../../src/services/browser-automation/browser-automation-service"
import { MarketplaceNotifier } from "../../src/services/marketplace/notifier"
import { handleFileSearch } from "../../src/kilo-provider/file-search"
import { fetchSnapshot } from "../../src/kilo-provider/config-snapshot"
import { slimPart } from "../../src/kilo-provider/slim-metadata"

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
})
