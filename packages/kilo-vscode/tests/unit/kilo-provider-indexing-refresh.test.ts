import { describe, expect, it, spyOn } from "bun:test"
import * as path from "node:path"
import type { Config } from "@kilocode/sdk/v2/client"
import { indexingConsentStore, type IndexingProject } from "../../src/indexing-consent"
import { fetchSnapshot } from "../../src/kilo-provider/config-snapshot"
import { VECTOR_DB_CACHE_KEY, writeVectorDbCache } from "../../src/kilo-provider/vector-db-cache"

// vscode mock is provided by the shared preload (tests/setup/vscode-mock.ts)
const { KiloProvider } = await import("../../src/KiloProvider")

type Internals = {
  connectionState: "connecting" | "connected" | "disconnected" | "error"
  currentSession: { id: string } | null
  cachedIndexingStatusMessage: unknown
  handleEvent: (event: unknown, directory?: string) => void
  reloadAfterAuthChange: () => Promise<void>
  handleUpdateConfig: (
    partial: Partial<Config>,
    project?: Partial<Config>,
    globalUnset?: string[][],
    projectUnset?: string[][],
  ) => Promise<void>
  fetchAndSendConfig: () => Promise<void>
  fetchAndSendConfigUpdated: () => Promise<void>
  fetchAndSendProviders: () => Promise<void>
  fetchAndSendAgents: () => Promise<void>
  fetchAndSendSkills: () => Promise<void>
  fetchAndSendCommands: () => Promise<void>
  fetchAndSendNotifications: () => Promise<void>
  fetchAndSendIndexingStatus: (directory?: string, projectId?: string) => Promise<void>
  sendIndexingSettings: (projectId?: string) => Promise<IndexingProject | undefined>
  setIndexingConsent: (projectId: string, enabled: boolean) => Promise<void>
  initializeConnection: () => Promise<void>
  connectionGeneration: number
  configBindings: {
    create: (input: unknown) => { id: string }
  }
}

function binding(internal: Internals, scope: "global" | "project") {
  return internal.configBindings.create({
    connection: internal.connectionGeneration,
    scope,
    directory: "/repo",
    target: {
      scope,
      path: scope === "global" ? "/config/kilo.jsonc" : "/repo/.kilo/kilo.jsonc",
      revision: `${scope}-revision`,
      exists: false,
      writable: true,
      raw: {},
    },
  })
}

function createConnection() {
  let drains = 0
  const patches: unknown[] = []
  // The merged global scope differs from the single write target, so a payload that
  // reads the wrong field is visible in the assertion.
  const merged = { permission: { bash: { "*": "ask", "touch *": "allow" } } }
  const mergedWorkspace = { permission: { bash: { "*": "deny" } } }
  const snapshot = {
    effective: {},
    workspaceConfig: mergedWorkspace,
    targets: {
      global: {
        scope: "global",
        path: "/config/kilo.jsonc",
        revision: "global-next",
        exists: true,
        writable: true,
        raw: { permission: { bash: { "touch *": "allow" } } },
      },
      project: {
        scope: "project",
        path: "/repo/.kilo/kilo.jsonc",
        revision: "project-next",
        exists: true,
        writable: true,
        raw: {},
      },
    },
  }
  const client = {
    global: {
      config: {
        get: async () => ({ data: {} }),
        update: async () => ({ data: {} }),
      },
    },
    config: {
      get: async () => ({ data: {} }),
      update: async () => ({ data: {} }),
      overlay: async () => ({ data: { global: merged, project: mergedWorkspace, targets: snapshot.targets } }),
      overlayUpdate: async (patch: unknown) => {
        patches.push(patch)
        return {
          data: {
            effective: snapshot.effective,
            global: merged,
            project: mergedWorkspace,
            targets: snapshot.targets,
          },
        }
      },
    },
    experimental: {
      capabilities: {
        get: async () => ({ data: { backgroundSubagents: true } }),
      },
    },
  }

  return {
    client,
    drains: () => drains,
    patches: () => patches,
    service: {
      drainPendingPrompts: async () => {
        drains += 1
      },
      getClient: () => client,
    },
  }
}

const initial = {
  state: "In Progress",
  message: "Indexing is initializing.",
  processedFiles: 0,
  totalFiles: 0,
  percent: 0,
}

const complete = {
  state: "Complete",
  message: "Index up-to-date.",
  processedFiles: 100,
  totalFiles: 100,
  percent: 100,
}

function indexing(dir = "/repo", root = dir) {
  const context = { globalState: { get: () => undefined, update: async () => {} } }
  const store = indexingConsentStore(context as never)
  store.project = async () => ({ id: "prj-test", root, label: "Project" })
  const client = {
    kilo: { profile: async () => ({ data: null }) },
    config: { warnings: async () => ({ data: [] }) },
  }
  const service = {
    getClient: () => client,
    getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
    getServerInfo: () => null,
    getConnectionError: () => null,
    resolveEventSessionId: () => undefined,
  }
  const provider = new KiloProvider({} as never, service as never, context as never)
  const internal = provider as unknown as Internals
  const messages: Array<Record<string, unknown>> = []
  provider.postMessage = (message) => void messages.push(message as Record<string, unknown>)
  provider.setSessionDirectory("ses_indexing", dir)
  internal.currentSession = { id: "ses_indexing" }
  return { internal, client, service, messages, store }
}

describe("KiloProvider indexing refresh", () => {
  it("shares snapshot payloads across load, SSE refresh, and post-save refresh", async () => {
    const conn = createConnection()
    const settings = () => ({
      maxCost: 0,
      languageCommitMessage: "sync",
      claudeMigration: false,
      browserAutomation: false,
      "agentManager.autoBranchNaming": true,
      "agentManager.branchPrefix": "",
    })
    const snapshot = await fetchSnapshot(conn.client as never, "/repo", settings)
    const provider = new KiloProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    const sent: Array<Record<string, unknown>> = []
    provider.postMessage = (message) => void sent.push(message as Record<string, unknown>)
    Object.assign(internal, { connectionState: "connected", configSettings: settings })
    await internal.fetchAndSendConfig()
    await internal.fetchAndSendConfigUpdated()
    // Save against the binding the latest config load issued, like the webview
    // does: each load supersedes older bindings for the same scope+directory.
    const issued = (sent[sent.length - 1]!.bindings as { global: { id: string } }).global.id
    await internal.handleUpdateConfig({ model: "test/global" }, {}, [], [], issued)

    // bindings carry fresh per-load revision state, so compare the payload
    // without them; each message still must carry a bindings object.
    const strip = (m: Record<string, unknown>) => {
      const { bindings, ...rest } = m
      expect(bindings).toMatchObject({ global: expect.anything() })
      return rest
    }
    const payload = {
      config: snapshot.config,
      globalConfig: snapshot.targets!.global.raw,
      mergedGlobalConfig: snapshot.mergedGlobal,
      homeDir: snapshot.homeDir,
      projectConfig: snapshot.targets!.project.raw,
      workspaceConfig: snapshot.workspaceConfig,
      collections: snapshot.collections,
      settings: snapshot.settings,
      features: snapshot.features,
    }
    expect(sent.map(strip)).toEqual([
      { type: "configLoaded", ...payload },
      { type: "configUpdated", ...payload },
      { type: "configUpdated", ...payload },
    ])
  })

  it("reloadAfterAuthChange refreshes providers immediately but waits for config before indexing", async () => {
    const provider = new KiloProvider({} as never, {} as never)
    const internal = provider as unknown as Internals
    const calls: string[] = []
    const config = Promise.withResolvers<void>()

    internal.fetchAndSendConfig = async () => {
      calls.push("config")
      await config.promise
      calls.push("configured")
    }
    internal.fetchAndSendProviders = async () => {
      calls.push("providers")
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
    internal.fetchAndSendNotifications = async () => {
      calls.push("notifications")
    }
    internal.fetchAndSendIndexingStatus = async () => {
      calls.push("indexing")
    }

    const pending = internal.reloadAfterAuthChange()
    try {
      expect(calls).toContain("providers")
      expect(calls).toContain("config")
      expect(calls).not.toContain("indexing")
    } finally {
      config.resolve()
      await pending
    }

    expect(calls.indexOf("indexing")).toBeGreaterThan(calls.indexOf("configured"))
  })

  it("handleUpdateConfig no longer eagerly fetches indexing status", async () => {
    const conn = createConnection()
    const provider = new KiloProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals

    let indexing = 0
    internal.connectionState = "connected"
    internal.fetchAndSendIndexingStatus = async () => {
      indexing += 1
    }

    await internal.handleUpdateConfig({})

    expect(conn.drains()).toBe(0)
    expect(indexing).toBe(0)
  })

  it("refreshes providers when prompt-training model visibility changes", async () => {
    const conn = createConnection()
    const provider = new KiloProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    let calls = 0
    internal.connectionState = "connected"
    internal.fetchAndSendProviders = async () => {
      calls += 1
    }
    const global = binding(internal, "global")

    await internal.handleUpdateConfig({ hide_prompt_training_models: true }, {}, [], [], global.id)

    expect(calls).toBe(1)
  })

  it("passes scoped unset paths to the config overlay endpoint", async () => {
    const conn = createConnection()
    const provider = new KiloProvider({} as never, conn.service as never)
    const internal = provider as unknown as Internals
    internal.connectionState = "connected"
    const global = binding(internal, "global")
    const project = binding(internal, "project")

    await internal.handleUpdateConfig(
      { indexing: { qdrant: { apiKey: undefined } } },
      { indexing: { searchMinScore: undefined } },
      [["indexing", "qdrant", "apiKey"]],
      [["indexing", "searchMinScore"]],
      global.id,
      project.id,
    )

    expect(conn.patches()).toEqual([
      expect.objectContaining({
        scope: "global",
        expected: { path: "/config/kilo.jsonc", revision: "global-revision" },
        set: { indexing: { qdrant: { apiKey: undefined } } },
        unset: [["indexing", "qdrant", "apiKey"]],
      }),
      expect.objectContaining({
        scope: "project",
        expected: { path: "/repo/.kilo/kilo.jsonc", revision: "project-revision" },
        set: { indexing: { searchMinScore: undefined } },
        unset: [["indexing", "searchMinScore"]],
      }),
    ])
  })

  it("reports a completed global scope when the project write conflicts", async () => {
    const target = (scope: "global" | "project", revision: string) => ({
      scope,
      path: scope === "global" ? "/config/kilo.jsonc" : "/repo/.kilo/kilo.jsonc",
      revision,
      exists: true,
      writable: true,
      raw: {},
    })
    const snapshot = {
      effective: { model: "test/global" },
      targets: { global: target("global", "global-next"), project: target("project", "project-revision") },
    }
    const client = {
      config: {
        overlayUpdate: async (input: { scope: string }) => {
          if (input.scope === "project") throw new Error("revision conflict")
          return { data: snapshot }
        },
      },
    }
    const provider = new KiloProvider(
      {} as never,
      { drainPendingPrompts: async () => {}, getClient: () => client } as never,
    )
    const internal = provider as unknown as Internals
    const messages: Array<Record<string, unknown>> = []
    provider.postMessage = (message) => messages.push(message as Record<string, unknown>)
    internal.connectionState = "connected"
    const global = binding(internal, "global")
    const project = binding(internal, "project")

    await internal.handleUpdateConfig(
      { model: "test/global" },
      { model: "test/project" },
      [],
      [],
      global.id,
      project.id,
    )

    expect(messages.find((message) => message.type === "configUpdateFailed")).toMatchObject({
      completedScopes: ["global"],
      config: snapshot.effective,
      bindings: { global: { target: snapshot.targets.global }, project: { target: snapshot.targets.project } },
    })
  })

  it.each(["/repo/.kilo/.kilocode/worktrees/feature", "/home/user/桌面/project", "/repo/100%/%2F/project"])(
    "fetchAndSendIndexingStatus writes consent with an encoded directory header: %s",
    async (dir) => {
      const calls: { input: RequestInfo | URL; init?: RequestInit }[] = []
      const original = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ input, init })
        return Response.json(initial)
      }) as typeof fetch

      try {
        await indexing(dir).internal.fetchAndSendIndexingStatus()

        expect(calls).toHaveLength(1)
        const call = calls.at(0)
        const headers = new Headers(call?.init?.headers)
        const auth = Buffer.from("kilo:secret").toString("base64")
        expect(headers.get("Authorization")).toBe(`Basic ${auth}`)
        expect(headers.get("x-kilo-directory")).toBe(encodeURIComponent(dir))
        expect(decodeURIComponent(headers.get("x-kilo-directory") ?? "")).toBe(dir)
        expect(call?.init?.method).toBe("PUT")
        expect(String(call?.input)).toBe("http://127.0.0.1:9999/indexing/consent")
        expect(JSON.parse(String(call?.init?.body))).toEqual({ enabled: false })
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it("keeps newer indexing.status when an older HTTP status response arrives", async () => {
    const fixture = indexing()
    const called = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    globalThis.fetch = (() => {
      called.resolve()
      return response.promise
    }) as typeof fetch

    const request = fixture.internal.fetchAndSendIndexingStatus()
    try {
      await called.promise
      fixture.internal.handleEvent({ type: "indexing.status", properties: { status: complete } }, "/repo")
      response.resolve(Response.json(initial))
      await request

      expect(fixture.messages).toEqual([expect.objectContaining({ type: "indexingStatusLoaded", status: complete })])
    } finally {
      response.resolve(Response.json(initial))
      await request
      globalThis.fetch = original
    }
  })

  it("keeps the Disabled consent response when progress arrives during the request", async () => {
    const fixture = indexing()
    const project = await fixture.store.project("/repo")
    fixture.store.list = async () => [project]
    const disabled = { ...initial, state: "Disabled", message: "Indexing consent is required." }
    const called = Promise.withResolvers<RequestInit | undefined>()
    const response = Promise.withResolvers<Response>()
    const original = globalThis.fetch
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      called.resolve(init)
      return response.promise
    }) as typeof fetch

    const request = fixture.internal.setIndexingConsent(project.id, false)
    try {
      const init = await called.promise
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: false })
      fixture.internal.handleEvent({ type: "indexing.status", properties: { status: initial } }, project.root)
      response.resolve(Response.json(disabled))
      await request

      expect(fixture.messages.filter((message) => message.type === "indexingStatusLoaded")).toEqual([
        expect.objectContaining({ status: initial, projectId: project.id }),
        expect.objectContaining({ status: disabled, projectId: project.id }),
      ])
    } finally {
      response.resolve(Response.json(disabled))
      await request
      globalThis.fetch = original
    }
  })

  it("applies a delayed consent save without replacing or invalidating the selected project status", async () => {
    const fixture = indexing()
    const project = await fixture.store.project("/repo")
    const prior = { id: "prj-other", root: "/other-repo", label: "Other" }
    const projects = [prior, project]
    const waiting = Promise.withResolvers<void>()
    const listing = Promise.withResolvers<IndexingProject[]>()
    let lists = 0
    fixture.store.list = async () => {
      if (++lists !== 2) return projects
      waiting.resolve()
      return listing.promise
    }
    const called = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const calls: Array<{ directory: string; enabled: boolean }> = []
    const original = globalThis.fetch
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const directory = decodeURIComponent(new Headers(init?.headers).get("x-kilo-directory") ?? "")
      calls.push({ directory, enabled: JSON.parse(String(init?.body)).enabled })
      if (directory === prior.root) return Promise.resolve(Response.json(initial))
      called.resolve()
      return response.promise
    }) as typeof fetch

    const saving = fixture.internal.setIndexingConsent(prior.id, true)
    let request: Promise<void> | undefined
    try {
      await waiting.promise
      await fixture.internal.sendIndexingSettings(project.id)
      request = fixture.internal.fetchAndSendIndexingStatus(project.root, project.id)
      await called.promise
      listing.resolve(projects)
      await saving
      expect(calls).toEqual([
        { directory: project.root, enabled: false },
        { directory: prior.root, enabled: true },
      ])
      response.resolve(Response.json(initial))
      await request
      fixture.internal.handleEvent({ type: "indexing.status", properties: { status: complete } }, project.root)

      expect(fixture.messages.filter((message) => message.type === "indexingStatusLoaded")).toEqual([
        expect.objectContaining({ status: initial, projectId: project.id }),
        expect.objectContaining({ status: complete, projectId: project.id }),
      ])
    } finally {
      listing.resolve(projects)
      response.resolve(Response.json(initial))
      await Promise.all([saving, request])
      globalThis.fetch = original
    }
  })

  it("accepts the resolved project root and rejects unrelated indexing.status events from a repo subfolder", async () => {
    const fixture = indexing("/repo/subfolder", "/repo")
    const original = globalThis.fetch
    globalThis.fetch = (async () => Response.json(initial)) as typeof fetch

    try {
      await fixture.internal.fetchAndSendIndexingStatus(undefined, "prj-test")
      const event = { type: "indexing.status", properties: { status: complete } }
      fixture.internal.handleEvent(event, "/other-repo")
      expect(fixture.messages).toHaveLength(1)

      fixture.internal.handleEvent(event, "/repo")
      expect(fixture.messages).toEqual([
        expect.objectContaining({ type: "indexingStatusLoaded", status: initial, projectId: "prj-test" }),
        expect.objectContaining({ type: "indexingStatusLoaded", status: complete, projectId: "prj-test" }),
      ])
    } finally {
      globalThis.fetch = original
    }
  })

  it("refreshes indexing on SSE reconnect without waiting for profile", async () => {
    const fixture = indexing()
    const callback = Promise.withResolvers<(state: Internals["connectionState"]) => Promise<void>>()
    const subscribe = () => () => {}
    Object.assign(fixture.service, {
      connect: async () => {},
      getClient: () => null,
      getConnectionState: () => "disconnected",
      onEventFiltered: subscribe,
      onStateChange: (listener: (state: Internals["connectionState"]) => Promise<void>) => {
        callback.resolve(listener)
        return () => {}
      },
      onNotificationDismissed: subscribe,
      onLanguageChanged: subscribe,
      onProfileChanged: subscribe,
      onEnrollmentChanged: subscribe,
      onFavoritesChanged: subscribe,
      onModelSelectorExpandedChanged: subscribe,
      onClearPendingPrompts: subscribe,
      registerDirectoryProvider: subscribe,
    })
    await fixture.internal.initializeConnection()
    expect(fixture.internal.connectionState).toBe("disconnected")

    const profile = Promise.withResolvers<{ data: null }>()
    const calls: string[] = []
    fixture.service.getClient = () => fixture.client
    fixture.client.kilo.profile = () => profile.promise
    fixture.internal.fetchAndSendIndexingStatus = async () => {
      calls.push("indexing")
    }

    const syncing = (await callback.promise)("connected")
    try {
      expect(calls).toEqual(["indexing"])
    } finally {
      profile.resolve({ data: null })
      await syncing
    }
  })

  it("forwards indexing.status when directory only differs by Windows drive casing", () => {
    const provider = new KiloProvider(
      {} as never,
      {
        resolveEventSessionId: () => undefined,
      } as never,
    )
    const internal = provider as unknown as Internals
    provider.setSessionDirectory("ses_worktree", "C:/Repo/Work")
    internal.currentSession = { id: "ses_worktree" }

    const desc = Object.getOwnPropertyDescriptor(process, "platform")
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    try {
      internal.handleEvent(
        {
          type: "indexing.status",
          properties: {
            status: {
              state: "Complete",
              message: "Done",
              processedFiles: 10,
              totalFiles: 10,
              percent: 100,
            },
          },
        },
        "c:/repo/work",
      )
    } finally {
      if (desc) Object.defineProperty(process, "platform", desc)
    }

    const msg = internal.cachedIndexingStatusMessage as { type?: string; status?: { state?: string } } | undefined
    expect(msg?.type).toBe("indexingStatusLoaded")
    expect(msg?.status?.state).toBe("Complete")
  })

  it("emits clearSessionID when fetching status for a session whose override was reset to workspace default", async () => {
    const fixture = indexing()
    const original = globalThis.fetch
    globalThis.fetch = (async () => Response.json(complete)) as typeof fetch
    try {
      await (
        fixture.internal.fetchAndSendIndexingStatus as unknown as (
          dir?: string,
          projectId?: string,
          sessionID?: string,
        ) => Promise<void>
      )(undefined, undefined, "ses_indexing")

      const loaded = fixture.messages.find((m) => m.type === "indexingStatusLoaded")
      expect(loaded).toMatchObject({
        type: "indexingStatusLoaded",
        status: complete,
        clearSessionID: "ses_indexing",
      })
      expect(loaded?.sessionID).toBeUndefined()
    } finally {
      globalThis.fetch = original
    }
  })

  it("refreshes scoped session status on directory indexing.status events even without targetKey", async () => {
    const fixture = indexing()
    const refreshed: Array<string | undefined> = []
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      scheduled.push({ fn, ms: Number(ms ?? 0) })
      return scheduled.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    try {
      ;(
        fixture.internal as unknown as {
          currentSession: { id: string; metadata?: Record<string, unknown> }
          fetchAndSendIndexingStatus: (dir?: string, projectId?: string, sessionID?: string) => Promise<void>
        }
      ).currentSession = {
        id: "ses_indexing",
        metadata: { "kilo.indexing": { includePaths: [] } },
      }
      ;(
        fixture.internal as unknown as {
          fetchAndSendIndexingStatus: (dir?: string, projectId?: string, sessionID?: string) => Promise<void>
        }
      ).fetchAndSendIndexingStatus = async (_dir, _projectId, sessionID) => {
        refreshed.push(sessionID)
      }

      fixture.internal.handleEvent(
        {
          type: "indexing.status",
          properties: { status: complete },
        },
        "/repo",
      )

      expect(scheduled).toHaveLength(1)
      expect(scheduled[0]!.ms).toBe(1000)
      scheduled[0]!.fn()
      expect(refreshed).toEqual(["ses_indexing"])
    } finally {
      timerSpy.mockRestore()
    }
  })

  it("refreshes workspace-default status on targetKey events when default config scopes includePaths", async () => {
    const fixture = indexing()
    const refreshed: Array<string | undefined> = []
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      scheduled.push({ fn, ms: Number(ms ?? 0) })
      return scheduled.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    try {
      ;(
        fixture.internal as unknown as {
          cachedConfigMessage: unknown
          fetchAndSendIndexingStatus: (dir?: string, projectId?: string, sessionID?: string) => Promise<void>
        }
      ).cachedConfigMessage = {
        type: "configLoaded",
        config: { indexing: { includePaths: ["projA", "projB"] } },
      }
      ;(
        fixture.internal as unknown as {
          fetchAndSendIndexingStatus: (dir?: string, projectId?: string, sessionID?: string) => Promise<void>
        }
      ).fetchAndSendIndexingStatus = async (_dir, _projectId, sessionID) => {
        refreshed.push(sessionID)
      }

      fixture.internal.handleEvent(
        {
          type: "indexing.status",
          properties: { status: complete, targetKey: "unit-projA" },
        },
        "/repo",
      )

      expect(scheduled).toHaveLength(1)
      expect(scheduled[0]!.ms).toBe(1000)
      scheduled[0]!.fn()
      expect(refreshed).toHaveLength(1)
      expect(refreshed[0]).toBeUndefined()
    } finally {
      timerSpy.mockRestore()
    }
  })

  it("schedules debounced draft indexing refresh via scheduleDraftIndexingRefresh", async () => {
    const fixture = indexing()
    const refreshed: Array<{ draftKey?: string; override?: unknown }> = []
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      scheduled.push({ fn, ms: Number(ms ?? 0) })
      return scheduled.length as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    try {
      const target = fixture.internal as unknown as {
        activeDraftIndexing: Map<string, Record<string, unknown>>
        scheduleDraftIndexingRefresh: () => void
        fetchAndSendIndexingStatus: (
          dir?: string,
          projectId?: string,
          sessionID?: string,
          override?: unknown,
          draftKey?: string,
        ) => Promise<void>
      }
      target.activeDraftIndexing.set("draft:1", { enabled: true, includePaths: ["pkg-a"] })
      target.fetchAndSendIndexingStatus = async (_dir, _projectId, _sessionID, override, draftKey) => {
        refreshed.push({ draftKey, override })
      }

      // Repeated calls coalesce into one 1000ms timer
      target.scheduleDraftIndexingRefresh()
      target.scheduleDraftIndexingRefresh()
      expect(scheduled).toHaveLength(1)
      expect(scheduled[0]!.ms).toBe(1000)

      scheduled[0]!.fn()
      expect(refreshed).toEqual([{ draftKey: "draft:1", override: { enabled: true, includePaths: ["pkg-a"] } }])
    } finally {
      timerSpy.mockRestore()
    }
  })

  describe("Globe vector database and rescan handlers", () => {
    type GlobeInternals = {
      handleRequestVectorDatabases: (notice?: { message?: string; error?: string }) => Promise<void>
      handleCreateVectorDatabase: (message: {
        name?: string
        includePaths: string[]
        provider?: string
        model?: string
        dimension?: number
        watcherMode?: string
        startNow?: boolean
      }) => Promise<void>
      handleVectorDatabaseAction: (id: string, action: string) => Promise<void>
      handleMergeVectorDatabases: (name: string, sourceIds: string[], mode: "virtual" | "physical") => Promise<void>
      handleRescanSessionIndexing: (
        sessionID?: string,
        override?: Record<string, unknown> | null,
        draftKey?: string,
      ) => Promise<void>
      resolveVectorDbRoot: () => Promise<{ baseUrl: string; auth: string; root: string } | null>
    }

    it("posts vectorDatabasesLoaded with an error when disconnected across list, create, action, and merge", async () => {
      const fixture = indexing()
      const globe = fixture.internal as unknown as GlobeInternals
      globe.resolveVectorDbRoot = async () => null

      await globe.handleRequestVectorDatabases()
      await globe.handleCreateVectorDatabase({ includePaths: ["pkg-a"] })
      await globe.handleVectorDatabaseAction("db-1", "compact")
      await globe.handleMergeVectorDatabases("merged", ["db-1", "db-2"], "virtual")

      const loaded = fixture.messages.filter((m) => m.type === "vectorDatabasesLoaded")
      expect(loaded).toHaveLength(4)
      for (const msg of loaded) {
        expect(msg.error).toBe("Server is not connected yet.")
        expect(msg.databases).toEqual([])
      }
    })

    it("consumes returned databases from create/action/merge without redundant GET /indexing/databases rescans", async () => {
      const fixture = indexing()
      const globe = fixture.internal as unknown as GlobeInternals
      const original = globalThis.fetch
      const calls: Array<{ method: string; url: string }> = []
      const sampleDb = { id: "db-1", kind: "unit", name: "pkg-a", diskBytes: 2048 }
      const virtualDb = { id: "virt-1", kind: "virtual", name: "Combined", diskBytes: 2048 }

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({ method: init?.method ?? "GET", url })
        return Response.json({ ok: true, message: "Done", databases: [sampleDb, virtualDb] })
      }) as typeof fetch

      try {
        await globe.handleCreateVectorDatabase({ name: "pkg-a", includePaths: ["pkg-a"], startNow: false })
        await globe.handleVectorDatabaseAction("db-1", "compact")
        await globe.handleMergeVectorDatabases("Combined", ["db-1", "db-2"], "virtual")

        expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
          "POST /indexing/databases",
          "POST /indexing/databases/action",
          "POST /indexing/databases/merge",
        ])
        const loaded = fixture.messages.filter((m) => m.type === "vectorDatabasesLoaded")
        expect(loaded).toHaveLength(3)
        // Virtual DB diskBytes must not be double-counted in totalDiskBytes
        expect(loaded[0]).toMatchObject({ totalDiskBytes: 2048, message: "Done", databases: [sampleDb, virtualDb] })
      } finally {
        globalThis.fetch = original
      }
    })

    it("parses JSON HTTP error bodies instead of posting raw HTTP status codes", async () => {
      const fixture = indexing()
      const globe = fixture.internal as unknown as GlobeInternals
      const original = globalThis.fetch
      const logSpy = spyOn(console, "error").mockImplementation(() => {})

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (init?.method === "POST" && url.includes("/indexing/databases/action")) {
          return new Response(JSON.stringify({ message: "Cannot delete database outside workspace." }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          })
        }
        return Response.json({
          workspacePath: "/repo",
          lancedbDirectory: "/tmp/lance",
          totalDiskBytes: 0,
          databases: [],
        })
      }) as typeof fetch

      try {
        await globe.handleVectorDatabaseAction("ext-db", "delete")
        const loaded = fixture.messages.find((m) => m.type === "vectorDatabasesLoaded")
        expect(loaded?.error).toBe("Cannot delete database outside workspace.")
      } finally {
        logSpy.mockRestore()
        globalThis.fetch = original
      }
    })

    it("deduplicates concurrent requestVectorDatabases polls and drops stale out-of-order responses", async () => {
      const fixture = indexing()
      const globe = fixture.internal as unknown as GlobeInternals
      const original = globalThis.fetch
      const first = Promise.withResolvers<Response>()
      let getCount = 0

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          getCount += 1
          if (getCount === 1) return first.promise
          return Response.json({
            workspacePath: "/repo",
            lancedbDirectory: "/tmp/lance",
            totalDiskBytes: 99,
            databases: [{ id: "newer" }],
          })
        }
        return Response.json({ ok: true, message: "Created", databases: [{ id: "from-mutation" }] })
      }) as typeof fetch

      try {
        const p1 = globe.handleRequestVectorDatabases()
        const p2 = globe.handleRequestVectorDatabases()
        await new Promise((r) => setTimeout(r, 0))
        expect(getCount).toBe(1)

        // A mutation completes while the initial GET poll is still in flight
        await globe.handleCreateVectorDatabase({ includePaths: ["pkg-a"] })
        first.resolve(
          Response.json({
            workspacePath: "/repo",
            lancedbDirectory: "/tmp/lance",
            totalDiskBytes: 1,
            databases: [{ id: "stale" }],
          }),
        )
        await Promise.all([p1, p2])

        const loaded = fixture.messages.filter((m) => m.type === "vectorDatabasesLoaded")
        expect(loaded).toHaveLength(1)
        expect(loaded[0]!.databases).toEqual([{ id: "from-mutation" }])
      } finally {
        globalThis.fetch = original
      }
    })

    it("triggers POST /indexing/rescan for scoped drafts and posts updated status", async () => {
      const fixture = indexing()
      const globe = fixture.internal as unknown as GlobeInternals
      const original = globalThis.fetch
      const seen: Array<{ method: string; url: string }> = []

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ method: init?.method ?? "GET", url: String(input) })
        return Response.json(complete)
      }) as typeof fetch

      try {
        await globe.handleRescanSessionIndexing(undefined, { enabled: true, includePaths: ["pkg-a"] }, "draft:2")
        expect(seen).toHaveLength(1)
        expect(seen[0]!.method).toBe("POST")
        expect(seen[0]!.url).toContain("/indexing/rescan")
        expect(seen[0]!.url).toContain("override=")
        const loaded = fixture.messages.find((m) => m.type === "indexingStatusLoaded")
        expect(loaded).toMatchObject({
          type: "indexingStatusLoaded",
          status: complete,
          sessionID: "draft:2",
        })
      } finally {
        globalThis.fetch = original
      }
    })

    describe("Globe cold-load cache and poll lifecycle", () => {
      type Loaded = {
        cached?: boolean
        error?: string
        totalDiskBytes?: number
        databases: Array<Record<string, unknown> & { status: Record<string, unknown> }>
      }

      const loaded = (messages: Array<Record<string, unknown>>): Loaded[] =>
        messages.filter((m) => m.type === "vectorDatabasesLoaded").map((m) => m as unknown as Loaded)

      const dbRow = (extra: Record<string, unknown> = {}) => ({
        id: "db-a",
        name: "alpha",
        kind: "unit",
        workspacePath: "/repo",
        includePaths: ["pkg-a"],
        provider: "openai-compatible",
        modelId: "qwen-embed",
        dimension: 1024,
        diskBytes: 2048,
        chunkCount: 120,
        fileCount: 12,
        complete: true,
        running: false,
        status: {
          state: "Complete",
          message: "Indexed (120 chunks)",
          processedFiles: 12,
          totalFiles: 12,
          percent: 100,
        },
        ...extra,
      })

      const body = (databases: unknown[], root = "/repo") =>
        Response.json({
          workspacePath: root,
          lancedbDirectory: "/tmp/lance-test",
          totalDiskBytes: databases.length * 2048,
          databases,
        })

      function cacheFixture(root = "/repo", mem: Map<string, unknown> = new Map()) {
        const globalState = {
          get: <T>(key: string) => mem.get(key) as T | undefined,
          update: async (key: string, value: unknown) => {
            if (value === undefined) mem.delete(key)
            else mem.set(key, value)
          },
        }
        const context = { globalState }
        const store = indexingConsentStore(context as never)
        store.project = async () => ({ id: "prj-test", root: path.resolve(root), label: "Project" })
        const client = {
          kilo: { profile: async () => ({ data: null }) },
          config: { warnings: async () => ({ data: [] }) },
        }
        const state = { connected: true }
        const service = {
          getClient: () => client,
          getServerConfig: () => (state.connected ? { baseUrl: "http://127.0.0.1:9999", password: "secret" } : null),
          getServerInfo: () => null,
          getConnectionError: () => null,
          resolveEventSessionId: () => undefined,
        }
        const provider = new KiloProvider({} as never, service as never, context as never)
        const internal = provider as unknown as Internals & { vectorDbPollInFlight: Promise<void> | null }
        const messages: Array<Record<string, unknown>> = []
        provider.postMessage = (message) => void messages.push(message as Record<string, unknown>)
        provider.setSessionDirectory("ses_globe_cache", root)
        internal.currentSession = { id: "ses_globe_cache" }
        const globe = internal as unknown as GlobeInternals
        return {
          internal,
          globalState,
          state,
          messages,
          mem,
          globe,
          load: (notice?: { message?: string; error?: string }) => globe.handleRequestVectorDatabases(notice),
        }
      }

      it("clears vectorDbPollInFlight after success and error and refetches on sequential non-overlapping requests", async () => {
        const f = cacheFixture()
        const original = globalThis.fetch
        const logSpy = spyOn(console, "error").mockImplementation(() => {})
        let calls = 0

        globalThis.fetch = (async () => {
          calls += 1
          if (calls === 3) throw new Error("boom-network")
          return body([dbRow({ id: `row-${calls}`, chunkCount: calls * 10 })])
        }) as typeof fetch

        try {
          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(calls).toBe(1)

          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(calls).toBe(2)
          expect(loaded(f.messages).map((m) => m.databases.at(0)?.id)).toEqual(["row-1", "row-2"])

          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(loaded(f.messages)).toHaveLength(3)
          expect(loaded(f.messages).at(-1)?.error).toBe("boom-network")

          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(calls).toBe(4)
          expect(loaded(f.messages).at(-1)?.databases.at(0)?.id).toBe("row-4")
          expect(loaded(f.messages).every((m) => !m.cached)).toBe(true)
        } finally {
          logSpy.mockRestore()
          globalThis.fetch = original
        }
      })

      it("recovers from disconnected/null first request on connected second request and seeds cache only once", async () => {
        const f = cacheFixture("/repo")
        await writeVectorDbCache(f.globalState, "/repo", {
          lancedbDirectory: "/tmp/lance-test",
          databases: [dbRow({ id: "cached-77", chunkCount: 77 })],
        })
        const original = globalThis.fetch
        let gets = 0
        globalThis.fetch = (async () => {
          gets += 1
          return body([dbRow({ id: "fresh-88", chunkCount: 88 })])
        }) as typeof fetch

        try {
          f.state.connected = false
          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          const first = loaded(f.messages)
          expect(first).toHaveLength(2)
          expect(first.at(0)).toMatchObject({ cached: true, databases: [{ id: "cached-77" }] })
          expect(first.at(1)?.error).toBe("Server is not connected yet.")
          expect(gets).toBe(0)

          f.state.connected = true
          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(gets).toBe(1)
          const all = loaded(f.messages)
          expect(all).toHaveLength(3)
          expect(all.at(-1)).toMatchObject({ databases: [{ id: "fresh-88" }] })
          expect(all.filter((m) => m.cached)).toHaveLength(1)
        } finally {
          globalThis.fetch = original
        }
      })

      it("catches root-resolution rejection, posts an error, clears in-flight state, and succeeds later", async () => {
        const f = cacheFixture()
        const original = globalThis.fetch
        const logSpy = spyOn(console, "error").mockImplementation(() => {})
        f.globe.resolveVectorDbRoot = async () => {
          throw new Error("git root resolution failed")
        }
        globalThis.fetch = (async () => body([dbRow({ id: "after-root-error" })])) as typeof fetch

        try {
          await expect(f.load()).resolves.toBeUndefined()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(loaded(f.messages)).toHaveLength(1)
          expect(loaded(f.messages).at(0)?.error).toBe("git root resolution failed")

          f.globe.resolveVectorDbRoot = async () => ({
            baseUrl: "http://127.0.0.1:9999",
            auth: "dGVzdA==",
            root: "/repo",
          })
          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          expect(loaded(f.messages).at(-1)?.databases.at(0)?.id).toBe("after-root-error")
          expect(loaded(f.messages).at(-1)?.error).toBeUndefined()
        } finally {
          logSpy.mockRestore()
          globalThis.fetch = original
        }
      })

      it("prevents delayed root resolution or late root rejection from clobbering newer responses or mutations", async () => {
        const original = globalThis.fetch
        const logSpy = spyOn(console, "error").mockImplementation(() => {})
        try {
          // Older root resolves after newer request response
          const older = cacheFixture("/repo-old")
          const slow = Promise.withResolvers<{ baseUrl: string; auth: string; root: string }>()
          const fast = Promise.withResolvers<{ baseUrl: string; auth: string; root: string }>()
          const roots = [() => slow.promise, () => fast.promise]
          older.globe.resolveVectorDbRoot = async () => {
            const next = roots.shift()
            if (next) return next()
            return { baseUrl: "http://127.0.0.1:9999", auth: "dGVzdA==", root: "/repo" }
          }
          let gets = 0
          globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            gets += 1
            const headers = (init?.headers ?? {}) as Record<string, string>
            const dir = decodeURIComponent(headers["x-kilo-directory"] ?? "")
            return body([dbRow({ id: `from-${dir}`, workspacePath: dir })], dir)
          }) as typeof fetch

          const first = older.load()
          const second = older.load({ message: "manual refresh" })
          fast.resolve({ baseUrl: "http://127.0.0.1:9999", auth: "dGVzdA==", root: "/repo-new" })
          await second
          slow.resolve({ baseUrl: "http://127.0.0.1:9999", auth: "dGVzdA==", root: "/repo-old" })
          await first
          expect(gets).toBe(1)
          expect(loaded(older.messages).map((m) => m.databases.at(0)?.id)).toEqual(["from-/repo-new"])
          expect(older.internal.vectorDbPollInFlight).toBeNull()

          // Older root rejects after newer mutation succeeds
          const nextFixture = cacheFixture("/repo")
          const late = Promise.withResolvers<{ baseUrl: string; auth: string; root: string }>()
          let rootCalls = 0
          nextFixture.globe.resolveVectorDbRoot = async () => {
            rootCalls += 1
            if (rootCalls === 1) return late.promise
            return { baseUrl: "http://127.0.0.1:9999", auth: "dGVzdA==", root: "/repo" }
          }
          const posts: string[] = []
          globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const method = init?.method ?? "GET"
            posts.push(method)
            if (method === "POST") {
              return Response.json({ ok: true, message: "Done", databases: [dbRow({ id: "from-mutation" })] })
            }
            return body([dbRow({ id: "from-stale-get" })])
          }) as typeof fetch

          const pendingGet = nextFixture.load()
          await nextFixture.globe.handleCreateVectorDatabase({ includePaths: ["pkg-a"] })
          late.reject(new Error("late root rejection"))
          await expect(pendingGet).resolves.toBeUndefined()
          expect(nextFixture.internal.vectorDbPollInFlight).toBeNull()
          expect(posts).toEqual(["POST"])
          const msgs = loaded(nextFixture.messages)
          expect(msgs).toHaveLength(1)
          expect(msgs.at(0)?.databases.at(0)?.id).toBe("from-mutation")
          expect(msgs.at(0)?.error).toBeUndefined()
        } finally {
          logSpy.mockRestore()
          globalThis.fetch = original
        }
      })

      it("posts sanitized cached data before a delayed fresh GET resolves and lets fresh success overwrite cache", async () => {
        const seed = cacheFixture("/repo")
        const original = globalThis.fetch
        const live = dbRow({
          id: "live-partial",
          chunkCount: 1200,
          fileCount: 50,
          complete: false,
          running: true,
          status: { state: "In Progress", message: "Indexing files", processedFiles: 20, totalFiles: 50, percent: 40 },
          codeChunk: "SECRET_CODE_CHUNK",
          vector: [0.1, 0.2],
          apiKey: "SECRET_KEY_DO_NOT_STORE",
        })
        globalThis.fetch = (async () =>
          body([
            live,
            dbRow({ id: "partial-db", complete: false, chunkCount: 55, fileCount: 6 }),
            dbRow({ id: "virtual-db", kind: "virtual", diskBytes: 99999 }),
          ])) as typeof fetch

        try {
          await seed.load()
          expect(loaded(seed.messages).at(0)?.databases.at(0)?.running).toBe(true)
          const storedRaw = JSON.stringify(seed.mem.get(VECTOR_DB_CACHE_KEY))
          expect(storedRaw).not.toContain("SECRET_CODE_CHUNK")
          expect(storedRaw).not.toContain("SECRET_KEY_DO_NOT_STORE")
          expect(storedRaw).not.toContain("In Progress")
          expect(storedRaw).not.toContain("apiKey")

          const reloaded = cacheFixture("/repo", seed.mem)
          const fresh = Promise.withResolvers<Response>()
          globalThis.fetch = (async () => fresh.promise) as typeof fetch
          const pending = reloaded.load()
          await new Promise((r) => setTimeout(r, 0))

          const early = loaded(reloaded.messages)
          expect(early).toHaveLength(1)
          expect(early.at(0)?.cached).toBe(true)
          expect(early.at(0)?.totalDiskBytes).toBe(2 * 2048)
          const rows = early.at(0)?.databases ?? []
          const liveCached = rows.find((r) => r.id === "live-partial")
          expect(liveCached?.running).toBe(false)
          expect(liveCached?.status).toMatchObject({
            state: "Standby",
            message: `Partial index (${(1200).toLocaleString()} chunks, resumable)`,
          })
          const partialCached = rows.find((r) => r.id === "partial-db")
          expect(partialCached?.status).toMatchObject({
            state: "Standby",
            message: "Partial index (55 chunks, resumable)",
          })
          expect(JSON.stringify(early.at(0))).not.toContain("codeChunk")
          expect(JSON.stringify(early.at(0))).not.toContain("apiKey")

          fresh.resolve(body([dbRow({ id: "authoritative-fresh", chunkCount: 333, complete: true })]))
          await pending
          const all = loaded(reloaded.messages)
          expect(all).toHaveLength(2)
          expect(all.at(-1)?.cached).toBeUndefined()
          expect(all.at(-1)?.databases.at(0)).toMatchObject({ id: "authoritative-fresh", chunkCount: 333 })
          const afterWrite = JSON.stringify(reloaded.mem.get(VECTOR_DB_CACHE_KEY))
          expect(afterWrite).toContain("authoritative-fresh")
          expect(afterWrite).not.toContain("live-partial")
        } finally {
          globalThis.fetch = original
        }
      })

      it("derives non-live Complete, Standby, and Disabled statuses on read even from tampered stored statuses", async () => {
        const root = path.resolve("/repo")
        const mem = new Map<string, unknown>([
          [
            VECTOR_DB_CACHE_KEY,
            {
              version: 1,
              roots: {
                [root]: {
                  root,
                  savedAt: Date.now(),
                  lancedbDirectory: "/tmp/lance",
                  databases: [
                    dbRow({ id: "c", complete: true, chunkCount: 42, fileCount: 5, running: true }),
                    dbRow({ id: "p", complete: false, chunkCount: 9, fileCount: 3, running: true }),
                    dbRow({ id: "z", complete: false, chunkCount: 0, fileCount: 0, running: true }),
                    dbRow({
                      id: "e",
                      complete: false,
                      chunkCount: 5,
                      fileCount: 2,
                      running: false,
                      status: { state: "Error", message: "old error", processedFiles: 0, totalFiles: 2, percent: 0 },
                    }),
                  ],
                },
              },
            },
          ],
        ])
        const f = cacheFixture("/repo", mem)
        const original = globalThis.fetch
        const fresh = Promise.withResolvers<Response>()
        globalThis.fetch = (async () => fresh.promise) as typeof fetch
        try {
          const pending = f.load()
          await new Promise((r) => setTimeout(r, 0))
          const msg = loaded(f.messages).at(0)
          expect(msg?.cached).toBe(true)
          const byId = (id: string) => msg?.databases.find((d) => d.id === id)
          expect(byId("c")).toMatchObject({
            running: false,
            status: {
              state: "Complete",
              message: "Indexed (42 chunks)",
              processedFiles: 5,
              totalFiles: 5,
              percent: 100,
            },
          })
          expect(byId("p")).toMatchObject({
            running: false,
            status: {
              state: "Standby",
              message: "Partial index (9 chunks, resumable)",
              processedFiles: 3,
              totalFiles: 3,
              percent: 0,
            },
          })
          expect(byId("z")).toMatchObject({
            running: false,
            status: { state: "Disabled", message: "Not indexed yet.", processedFiles: 0, totalFiles: 0, percent: 0 },
          })
          expect(byId("e")?.running).toBe(false)
          expect(byId("e")?.status.state).toBe("Standby")
          fresh.resolve(body([]))
          await pending
        } finally {
          globalThis.fetch = original
        }
      })

      it("keeps cache root-keyed and tolerates corrupt/old cache values and storage get/update failures", async () => {
        const shared = new Map<string, unknown>()
        const original = globalThis.fetch
        const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
        try {
          const a = cacheFixture("/repo-a", shared)
          globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const headers = (init?.headers ?? {}) as Record<string, string>
            const dir = decodeURIComponent(headers["x-kilo-directory"] ?? "")
            return body([dbRow({ id: `db-for-${dir}`, workspacePath: dir })], dir)
          }) as typeof fetch
          await a.load()

          const b = cacheFixture("/repo-b", shared)
          b.messages.length = 0
          await b.load()
          expect(loaded(b.messages).every((m) => !m.cached)).toBe(true)

          const bReload = cacheFixture("/repo-b", shared)
          bReload.globe.resolveVectorDbRoot = async () => ({
            baseUrl: "http://127.0.0.1:9999",
            auth: "dGVzdA==",
            root: "/repo-b",
          })
          await bReload.load()
          const bCached = loaded(bReload.messages).filter((m) => m.cached)
          expect(bCached).toHaveLength(1)
          expect(bCached.at(0)?.databases.map((d) => d.id)).toEqual(["db-for-/repo-b"])

          const corruptValues: unknown[] = [
            null,
            "string-garbage",
            42,
            [],
            {},
            { version: 2, roots: {} },
            { version: 1, roots: null },
            { version: 1, roots: { [path.resolve("/repo-a")]: "bad" } },
            {
              version: 1,
              roots: {
                [path.resolve("/repo-a")]: {
                  root: path.resolve("/repo-b"),
                  savedAt: Date.now(),
                  lancedbDirectory: "/tmp",
                  databases: [dbRow()],
                },
              },
            },
            {
              version: 1,
              roots: {
                [path.resolve("/repo-a")]: {
                  root: path.resolve("/repo-a"),
                  savedAt: Date.now(),
                  lancedbDirectory: "/tmp",
                  databases: [{ garbage: true }],
                },
              },
            },
          ]
          for (const value of corruptValues) {
            shared.set(VECTOR_DB_CACHE_KEY, value)
            const c = cacheFixture("/repo-a", shared)
            await c.load()
            expect(loaded(c.messages).some((m) => m.cached)).toBe(false)
            expect(loaded(c.messages).at(-1)?.error).toBeUndefined()
          }

          const throwingGet = cacheFixture("/repo-a", new Map())
          throwingGet.globalState.get = () => {
            throw new Error("state read failed")
          }
          throwingGet.globalState.update = async () => {
            throw new Error("state write failed")
          }
          await throwingGet.load()
          expect(loaded(throwingGet.messages)).toHaveLength(1)
          expect(loaded(throwingGet.messages).at(0)?.error).toBeUndefined()

          const rejectingUpdate = cacheFixture("/repo-a", new Map())
          rejectingUpdate.globalState.update = async () => {
            throw new Error("state write failed")
          }
          await rejectingUpdate.load()
          expect(loaded(rejectingUpdate.messages)).toHaveLength(1)
          expect(loaded(rejectingUpdate.messages).at(0)?.error).toBeUndefined()
        } finally {
          warnSpy.mockRestore()
          globalThis.fetch = original
        }
      })

      it("does not overwrite cache on fresh failure and does not replay stale cache on later requests", async () => {
        const seed = cacheFixture("/repo")
        await writeVectorDbCache(seed.globalState, "/repo", {
          lancedbDirectory: "/tmp/lance-test",
          databases: [dbRow({ id: "cached-good", chunkCount: 100 })],
        })
        const before = JSON.stringify(seed.mem.get(VECTOR_DB_CACHE_KEY))
        const f = cacheFixture("/repo", seed.mem)
        const original = globalThis.fetch
        const logSpy = spyOn(console, "error").mockImplementation(() => {})
        let mode: "fail" | "ok" = "fail"
        globalThis.fetch = (async () => {
          if (mode === "fail") {
            return new Response(JSON.stringify({ message: "Backend unavailable" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            })
          }
          return body([dbRow({ id: "fresh-after-error", chunkCount: 150 })])
        }) as typeof fetch

        try {
          await f.load()
          expect(loaded(f.messages)).toHaveLength(2)
          expect(loaded(f.messages).at(0)?.cached).toBe(true)
          expect(loaded(f.messages).at(1)?.error).toBe("Backend unavailable")
          expect(JSON.stringify(f.mem.get(VECTOR_DB_CACHE_KEY))).toBe(before)

          mode = "ok"
          await f.load()
          expect(f.internal.vectorDbPollInFlight).toBeNull()
          const all = loaded(f.messages)
          expect(all).toHaveLength(3)
          expect(all.filter((m) => m.cached)).toHaveLength(1)
          expect(all.at(-1)?.databases.at(0)?.id).toBe("fresh-after-error")
          expect(JSON.stringify(f.mem.get(VECTOR_DB_CACHE_KEY))).toContain("fresh-after-error")
        } finally {
          logSpy.mockRestore()
          globalThis.fetch = original
        }
      })

      it("persists successful mutation listings to cache (respecting result.ok) and seeds them on offline reload", async () => {
        const f = cacheFixture("/repo")
        await writeVectorDbCache(f.globalState, "/repo", {
          lancedbDirectory: "/tmp/lance-test",
          databases: [dbRow({ id: "before-mutation", chunkCount: 100 })],
        })
        const original = globalThis.fetch
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if ((init?.method ?? "GET") === "POST" && url.endsWith("/indexing/databases")) {
            return Response.json({
              ok: true,
              message: "Created",
              databases: [dbRow({ id: "after-create", chunkCount: 333, running: true })],
            })
          }
          return Response.json({
            ok: false,
            message: "Delete refused",
            databases: [dbRow({ id: "from-failed-action" })],
          })
        }) as typeof fetch

        try {
          await f.globe.handleCreateVectorDatabase({ includePaths: ["pkg-a"] })
          const afterCreate = JSON.stringify(f.mem.get(VECTOR_DB_CACHE_KEY))
          expect(afterCreate).toContain("after-create")
          expect(afterCreate).not.toContain("before-mutation")
          expect(afterCreate).not.toContain('"running":true')

          await f.globe.handleVectorDatabaseAction("after-create", "delete")
          const afterFailedAction = JSON.stringify(f.mem.get(VECTOR_DB_CACHE_KEY))
          expect(afterFailedAction).toContain("after-create")
          expect(afterFailedAction).not.toContain("from-failed-action")

          // Simulate window reload while the server is still disconnected
          const reloaded = cacheFixture("/repo", f.mem)
          reloaded.state.connected = false
          await reloaded.load()
          const msgs = loaded(reloaded.messages)
          expect(msgs).toHaveLength(2)
          expect(msgs.at(0)?.cached).toBe(true)
          expect(msgs.at(0)?.databases.at(0)).toMatchObject({ id: "after-create", running: false })
          expect(msgs.at(1)?.error).toBe("Server is not connected yet.")
          expect(JSON.stringify(reloaded.mem.get(VECTOR_DB_CACHE_KEY))).toBe(afterFailedAction)
        } finally {
          globalThis.fetch = original
        }
      })

      it("caps persisted cache to 16 roots", async () => {
        const mem = new Map<string, unknown>()
        const fixture = cacheFixture("/repo-0", mem)
        for (let i = 0; i < 20; i++) {
          await writeVectorDbCache(fixture.globalState, `/repo-${i}`, {
            lancedbDirectory: "/tmp/lance",
            databases: [dbRow()],
          })
        }
        const stored = mem.get(VECTOR_DB_CACHE_KEY) as { version: number; roots: Record<string, unknown> }
        expect(stored.version).toBe(2)
        expect(Object.keys(stored.roots)).toHaveLength(16)
        expect(Object.keys(stored.roots)).toContain(path.resolve("/repo-19"))
      })
    })
  })
})
