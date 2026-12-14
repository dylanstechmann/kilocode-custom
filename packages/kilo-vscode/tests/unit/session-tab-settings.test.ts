import { describe, expect, it } from "bun:test"
import {
  SESSION_TAB_SETTINGS_METADATA_KEY,
  equalSessionTabSettings,
  parseSessionTabSettings,
  sessionTabSettings,
  updateSessionTabSettings,
  withSessionTabSettings,
} from "../../src/shared/session-tab-settings"
import { sessionToWebview } from "../../src/kilo-provider-utils"
import { fetchOpenAIModels } from "../../src/shared/fetch-models"
import {
  applyIndexingOverrideToConfig,
  compactIndexingOverride,
  mergeTabSettingsPatch,
  resolveTabConfig,
  sanitizeImportedBaseConfig,
} from "../../webview-ui/src/context/tab-config-utils"
import {
  getTabSettings,
  getTabSettingsRequest,
  hasTabSettingsOverride,
  moveTabSettings,
  setTabSettings,
} from "../../webview-ui/src/context/session-tab-settings-state"
import { validateCustomProvider } from "../../webview-ui/src/components/settings/CustomProviderValidation"
import { indexingConsentStore, migrateLegacyWorkspaceIndexingConsent } from "../../src/indexing-consent"

const { KiloProvider } = await import("../../src/KiloProvider")

describe("session-tab-settings shared helpers", () => {
  it("parses valid config and ui settings while stripping dangerous keys and provider credentials", () => {
    const parsed = parseSessionTabSettings({
      config: {
        compaction: { threshold_percent: 30, context_window: 262144, auto: true },
        model: "refuseless_openai_compatible/kimi-k3.1-pro-abliterated",
        provider: {
          openrouter: {
            options: {
              apiKey: "secret-should-not-persist",
              provider: { sort: "throughput" },
            },
          },
        },
        __proto__: { evil: true },
      },
      settings: {
        showTokenThroughput: false,
        fontSize: 15,
      },
    })
    expect(parsed).toEqual({
      config: {
        compaction: { threshold_percent: 30, context_window: 262144, auto: true },
        model: "refuseless_openai_compatible/kimi-k3.1-pro-abliterated",
        provider: {
          openrouter: {
            options: {
              provider: { sort: "throughput" },
            },
          },
        },
      },
      settings: {
        showTokenThroughput: false,
        fontSize: 15,
      },
    })
  })

  it("writes, projects, and clears kilo.tab_settings in session metadata", () => {
    const next = withSessionTabSettings(
      { other: 1 },
      { config: { compaction: { threshold_percent: 24, context_window: 131072 } } },
    )
    expect(next).toEqual({
      other: 1,
      [SESSION_TAB_SETTINGS_METADATA_KEY]: {
        config: { compaction: { threshold_percent: 24, context_window: 131072 } },
      },
    })
    expect(sessionTabSettings(next)).toEqual({
      config: { compaction: { threshold_percent: 24, context_window: 131072 } },
    })

    const projected = sessionToWebview({
      id: "ses_tab1",
      title: "Tab 1",
      time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
      metadata: next,
    } as any)
    expect(projected.tabSettings).toEqual({
      config: { compaction: { threshold_percent: 24, context_window: 131072 } },
    })

    const cleared = withSessionTabSettings(next, null)
    expect(cleared).toEqual({ other: 1 })
    expect(sessionTabSettings(cleared)).toBeNull()
  })

  it("skips session.update when tab settings are unchanged", async () => {
    let updates = 0
    let storedMetadata: Record<string, unknown> | undefined = {}
    const client = {
      session: {
        get: async () => ({ data: { id: "ses_1", metadata: storedMetadata } }),
        update: async (args: { metadata: Record<string, unknown> }) => {
          updates += 1
          storedMetadata = args.metadata
          return { data: { id: "ses_1", metadata: storedMetadata } }
        },
      },
    } as any

    expect(equalSessionTabSettings(null, {})).toBe(true)
    await updateSessionTabSettings({ client, sessionID: "ses_1", directory: "/ws", tabSettings: null })
    expect(updates).toBe(0)

    await updateSessionTabSettings({
      client,
      sessionID: "ses_1",
      directory: "/ws",
      tabSettings: { config: { compaction: { threshold_percent: 30 } } },
    })
    expect(updates).toBe(1)

    await updateSessionTabSettings({
      client,
      sessionID: "ses_1",
      directory: "/ws",
      tabSettings: { config: { compaction: { threshold_percent: 30 } } },
    })
    expect(updates).toBe(1)
  })
})

describe("tab-config-utils and session-tab-settings-state", () => {
  it("imports global settings as tab defaults while forcing indexing disabled until enabled per tab", () => {
    const base = {
      model: "openrouter/model-a",
      compaction: { threshold_percent: 30 },
      indexing: {
        enabled: true,
        provider: "openrouter" as const,
        model: "qwen/qwen3-embedding-8b",
        dimension: 4096,
      },
    }

    const sanitized = sanitizeImportedBaseConfig(base)
    expect(sanitized.indexing?.enabled).toBe(false)
    expect(sanitized.indexing?.model).toBe("qwen/qwen3-embedding-8b")

    // Tab 1 enables indexing only for uniStemCourseSimulators and lowers compaction to 24%
    const tab1 = resolveTabConfig({
      base,
      saved: { compaction: { threshold_percent: 24, context_window: 131072 } },
      indexingOverride: { enabled: true, includePaths: ["uniStemCourseSimulators"] },
    })
    expect(tab1.compaction?.threshold_percent).toBe(24)
    expect(tab1.compaction?.context_window).toBe(131072)
    expect(tab1.indexing?.enabled).toBe(true)
    expect(tab1.indexing?.includePaths).toEqual(["uniStemCourseSimulators"])
    expect(tab1.indexing?.model).toBe("qwen/qwen3-embedding-8b")

    // Tab 2 keeps indexing disabled and clears threshold_percent to null
    const tab2 = resolveTabConfig({
      base,
      saved: { compaction: { threshold_percent: null } },
      indexingOverride: null,
    })
    expect(tab2.compaction?.threshold_percent).toBeUndefined()
    expect(tab2.indexing?.enabled).toBe(false)
  })

  it("merges staged tab settings patches preserving explicit null clears and stripping indexing", () => {
    const merged = mergeTabSettingsPatch(
      { config: { compaction: { threshold_percent: 30 } }, settings: { fontSize: 14 } },
      { compaction: { threshold_percent: null, context_window: 200000 }, indexing: { enabled: true } },
      { showTokenThroughput: false },
    )
    expect(merged).toEqual({
      config: { compaction: { threshold_percent: null, context_window: 200000 } },
      settings: { fontSize: 14, showTokenThroughput: false },
    })
  })

  it("compacts indexing overrides while preserving explicit null clears and stripping includePaths/provider nulls", () => {
    expect(compactIndexingOverride({ enabled: true, includePaths: ["uniStemCourseSimulators"] })).toEqual({
      enabled: true,
      includePaths: ["uniStemCourseSimulators"],
    })
    expect(compactIndexingOverride({ includePaths: [] })).toEqual({ includePaths: [] })
    expect(compactIndexingOverride({ enabled: false, includePaths: null })).toEqual({ enabled: false })
    expect(
      compactIndexingOverride({
        provider: "openai-compatible",
        model: null,
        dimension: null,
        openrouterSpecificProvider: null,
        watcherDebounceMs: null,
      }),
    ).toEqual({
      provider: "openai-compatible",
      model: null,
      dimension: null,
      openrouterSpecificProvider: null,
      watcherDebounceMs: null,
    })
    expect(compactIndexingOverride({ provider: null })).toBeNull()

    const cleared = applyIndexingOverrideToConfig(
      {
        enabled: true,
        provider: "openrouter",
        model: "qwen/qwen3-embedding-8b",
        dimension: 4096,
        watcherDebounceMs: 1500,
        openrouter: { specificProvider: "deepinfra" },
      },
      {
        enabled: true,
        provider: "openai-compatible",
        model: null,
        dimension: null,
        watcherDebounceMs: null,
        openrouterSpecificProvider: null,
      },
    )
    expect(cleared.provider).toBe("openai-compatible")
    expect(cleared.model).toBeUndefined()
    expect(cleared.dimension).toBeUndefined()
    expect(cleared.watcherDebounceMs).toBeUndefined()
    expect(cleared.openrouter?.specificProvider).toBeUndefined()
  })

  it("transfers draft tab settings on session promotion", () => {
    const sessions = {
      ses_1: {
        id: "ses_1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        tabSettings: { config: { compaction: { threshold_percent: 40 } } },
      },
    }
    expect(getTabSettings({}, sessions, "ses_1")).toEqual({ config: { compaction: { threshold_percent: 40 } } })
    const draft = setTabSettings({}, "sidebar-pending:abc", { config: { compaction: { threshold_percent: 25 } } })
    expect(hasTabSettingsOverride(getTabSettingsRequest(draft, "sidebar-pending:abc"))).toBe(true)
    const moved = moveTabSettings(draft, "sidebar-pending:abc", "ses_2")
    expect(getTabSettingsRequest(moved, "sidebar-pending:abc")).toBeUndefined()
    expect(getTabSettings(moved, sessions, "ses_2")).toEqual({ config: { compaction: { threshold_percent: 25 } } })
  })
})

describe("custom provider context/output limits", () => {
  it("extracts context and output limits from OpenAI-compatible /models responses", async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json({
        data: [
          { id: "model-vllm", name: "vLLM Model", max_model_len: 131072, max_completion_tokens: 16384 },
          { id: "model-or", context_length: 262144, top_provider: { max_completion_tokens: 32768 } },
          { id: "model-plain" },
        ],
      })) as typeof fetch

    try {
      const models = await fetchOpenAIModels({ baseURL: "https://api.example.invalid/v1" })
      expect(models).toEqual([
        { id: "model-or", name: "model-or", limit: { context: 262144, output: 32768 } },
        { id: "model-plain", name: "model-plain" },
        { id: "model-vllm", name: "vLLM Model", limit: { context: 131072, output: 16384 } },
      ])
    } finally {
      globalThis.fetch = original
    }
  })

  it("validates and serializes optional model contextLimit and outputLimit", () => {
    const ok = validateCustomProvider({
      form: {
        providerID: "custom_llm",
        name: "Custom LLM",
        npm: "@ai-sdk/openai-compatible",
        baseURL: "https://api.example.invalid/v1",
        apiKey: "sk-test",
        models: [
          {
            id: "kimi-k3",
            name: "Kimi K3",
            reasoning: false,
            supportsImages: false,
            modalities: {},
            variants: [],
            contextLimit: "262144",
            outputLimit: "16384",
          },
        ],
        headers: [{ key: "", value: "" }],
        saving: false,
      },
      t: (k) => k,
      editing: false,
      disabledProviders: [],
      existingProviderIDs: new Set(),
    })
    expect(ok.result?.config.models).toEqual({
      "kimi-k3": {
        name: "Kimi K3",
        limit: { context: 262144, output: 16384 },
      },
    })

    const bad = validateCustomProvider({
      form: {
        providerID: "custom_llm",
        name: "Custom LLM",
        npm: "@ai-sdk/openai-compatible",
        baseURL: "https://api.example.invalid/v1",
        apiKey: "sk-test",
        models: [
          {
            id: "kimi-k3",
            name: "Kimi K3",
            reasoning: false,
            supportsImages: false,
            modalities: {},
            variants: [],
            contextLimit: "-100",
          },
        ],
        headers: [{ key: "", value: "" }],
        saving: false,
      },
      t: (k) => k,
      editing: false,
      disabledProviders: [],
      existingProviderIDs: new Set(),
    })
    expect(bad.result).toBeUndefined()
    expect(bad.errors.models[0]?.contextLimit).toBeDefined()
  })
})

describe("KiloProvider inline per-tab settings & scoped draft indexing", () => {
  function createMessageHarness(client: unknown = null) {
    let listener: ((msg: Record<string, unknown>) => Promise<void>) | undefined
    const service = {
      getClient: () => client,
      getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
      onSessionAcknowledged: () => () => {},
    }
    const provider = new KiloProvider({} as never, service as never)
    const posted: Array<Record<string, unknown>> = []
    provider.postMessage = (msg) => void posted.push(msg as Record<string, unknown>)
    ;(
      provider as unknown as {
        setupWebviewMessageHandler: (webview: {
          onDidReceiveMessage: (cb: (msg: Record<string, unknown>) => Promise<void>) => { dispose: () => void }
        }) => void
      }
    ).setupWebviewMessageHandler({
      onDidReceiveMessage: (cb) => {
        listener = cb
        return { dispose: () => {} }
      },
    })
    return {
      provider,
      posted,
      dispatch: async (msg: Record<string, unknown>) => {
        if (!listener) throw new Error("webview message listener was not attached")
        await listener(msg)
      },
    }
  }

  it("routes openSettingsPanel and openSettingsTab inline to the current tab webview instead of a global panel", async () => {
    const { posted, dispatch } = createMessageHarness(null)

    await dispatch({ type: "openSettingsPanel", tab: "context" })
    await dispatch({ type: "openSettingsTab", tab: "indexing", subtab: "scope", focus: "folders" })

    expect(posted).toEqual([
      { type: "navigate", view: "settings", tab: "context" },
      { type: "navigate", view: "settings", tab: "indexing", subtab: "scope", focus: "folders" },
    ])
  })

  it("fetches draft tab indexing status with inline override directly without calling PUT /indexing/consent", async () => {
    const state = new Map<string, unknown>()
    const context = {
      globalState: {
        get: (key: string) => state.get(key),
        update: async (key: string, value: unknown) => {
          state.set(key, value)
        },
      },
    }
    const store = indexingConsentStore(context as never)
    store.project = async () => ({ id: "prj-ws", root: "/workspace", label: "workspace" })

    let listener: ((msg: Record<string, unknown>) => Promise<void>) | undefined
    const service = {
      getClient: () => ({}),
      getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
      onSessionAcknowledged: () => () => {},
    }
    const provider = new KiloProvider({} as never, service as never, context as never)
    const posted: Array<Record<string, unknown>> = []
    provider.postMessage = (msg) => void posted.push(msg as Record<string, unknown>)
    ;(provider as unknown as { getWorkspaceDirectory: () => string }).getWorkspaceDirectory = () => "/workspace"
    ;(
      provider as unknown as {
        setupWebviewMessageHandler: (webview: {
          onDidReceiveMessage: (cb: (msg: Record<string, unknown>) => Promise<void>) => { dispose: () => void }
        }) => void
      }
    ).setupWebviewMessageHandler({
      onDidReceiveMessage: (cb) => {
        listener = cb
        return { dispose: () => {} }
      },
    })

    const fetchCalls: Array<{ url: string; method?: string }> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), method: init?.method })
      return Response.json({
        state: "Complete",
        message: "Indexed uniStemCourseSimulators",
        processedFiles: 12,
        totalFiles: 12,
        percent: 100,
      })
    }) as typeof fetch

    try {
      await listener!({
        type: "requestIndexingStatus",
        draftKey: "sidebar-pending:draft-1",
        indexingOverride: { enabled: true, includePaths: ["uniStemCourseSimulators"] },
      })
      await new Promise((r) => setTimeout(r, 20))

      // MUST NEVER call PUT /indexing/consent on whole workspace!
      expect(fetchCalls).toHaveLength(1)
      expect(fetchCalls[0]!.method).toBe("GET")
      expect(fetchCalls[0]!.url).toContain("/indexing/status?")
      expect(fetchCalls[0]!.url).not.toContain("/indexing/consent")
      const url = new URL(fetchCalls[0]!.url)
      expect(JSON.parse(url.searchParams.get("override")!)).toEqual({
        enabled: true,
        includePaths: ["uniStemCourseSimulators"],
      })
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "indexingStatusLoaded",
          sessionID: "sidebar-pending:draft-1",
          status: expect.objectContaining({ state: "Complete", processedFiles: 12 }),
        }),
      )
    } finally {
      globalThis.fetch = original
    }
  })

  it("clears legacy global workspace-wide indexing consent once on migration", async () => {
    const state = new Map<string, unknown>([
      ["kilo.indexingConsent.v1", { version: 1, projects: { "prj-workspace": true } }],
    ])
    const context = {
      globalState: {
        get: (key: string) => state.get(key),
        update: async (key: string, value: unknown) => {
          state.set(key, value)
        },
      },
    }
    const store = indexingConsentStore(context as never)
    expect(store.enabled("prj-workspace")).toBe(true)

    await migrateLegacyWorkspaceIndexingConsent(context as never)
    expect(store.enabled("prj-workspace")).toBe(false)

    // Subsequent runs are idempotent no-ops
    await store.set("prj-explicit", true)
    await migrateLegacyWorkspaceIndexingConsent(context as never)
    expect(store.enabled("prj-explicit")).toBe(true)
  })

  it("tracks multiple concurrent draft tabs independently without race-canceling or calling /indexing/consent", async () => {
    const context = { globalState: { get: () => undefined, update: async () => {} } }
    const store = indexingConsentStore(context as never)
    store.project = async () => ({ id: "prj-ws", root: "/workspace", label: "workspace" })
    const service = {
      getClient: () => ({}),
      getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
      getServerInfo: () => null,
      getConnectionError: () => null,
      resolveEventSessionId: () => undefined,
      onSessionAcknowledged: () => () => {},
    }
    const provider = new KiloProvider({} as never, service as never, context as never)
    const posted: Array<Record<string, unknown>> = []
    provider.postMessage = (message) => void posted.push(message as Record<string, unknown>)

    let listener: ((msg: unknown) => Promise<void> | void) | undefined
    ;(provider as unknown as { setupWebviewMessageHandler: (wv: unknown) => void }).setupWebviewMessageHandler({
      onDidReceiveMessage: (cb: (msg: unknown) => Promise<void> | void) => {
        listener = cb
        return { dispose: () => {} }
      },
    })

    const fetchCalls: Array<{ url: string; method?: string }> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), method: init?.method })
      const url = new URL(String(input))
      const parsed = JSON.parse(url.searchParams.get("override") ?? "{}") as { includePaths?: string[] }
      // Add small delay so both concurrent requests overlap in flight
      await new Promise((r) => setTimeout(r, 10))
      return Response.json({
        state: "Complete",
        message: `Indexed ${parsed.includePaths?.join(",") ?? ""}`,
        processedFiles: 5,
        totalFiles: 5,
        percent: 100,
      })
    }) as typeof fetch

    try {
      await Promise.all([
        listener!({
          type: "requestIndexingStatus",
          draftKey: "sidebar-pending:draft-a",
          indexingOverride: { enabled: true, includePaths: ["uniStemCourseSimulators"] },
        }),
        listener!({
          type: "requestIndexingStatus",
          draftKey: "sidebar-pending:draft-b",
          indexingOverride: { enabled: true, includePaths: ["kilocode"] },
        }),
      ])
      await new Promise((r) => setTimeout(r, 40))

      expect(fetchCalls.every((c) => c.method === "GET" && !c.url.includes("/indexing/consent"))).toBe(true)
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "indexingStatusLoaded",
          sessionID: "sidebar-pending:draft-a",
          status: expect.objectContaining({ message: "Indexed uniStemCourseSimulators" }),
        }),
      )
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "indexingStatusLoaded",
          sessionID: "sidebar-pending:draft-b",
          status: expect.objectContaining({ message: "Indexed kilocode" }),
        }),
      )

      // Disabling draft-a removes only draft-a and posts Disabled without hitting /indexing/consent
      await listener!({
        type: "requestIndexingStatus",
        draftKey: "sidebar-pending:draft-a",
        indexingOverride: null,
      })
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "indexingStatusLoaded",
          sessionID: "sidebar-pending:draft-a",
          status: expect.objectContaining({ state: "Disabled" }),
        }),
      )
    } finally {
      globalThis.fetch = original
    }
  })

  it("resets a session's indexing to Disabled without pushing workspace-wide consent", async () => {
    const context = { globalState: { get: () => undefined, update: async () => {} } }
    let storedMetadata: Record<string, unknown> = {
      "kilo.indexing": { enabled: true, includePaths: ["uniStemCourseSimulators"] },
    }
    const client = {
      session: {
        get: async () => ({
          data: {
            id: "ses_reset",
            title: "Tab 1",
            time: { created: 1, updated: 1 },
            metadata: storedMetadata,
          },
        }),
        update: async (args: { metadata: Record<string, unknown> }) => {
          storedMetadata = args.metadata
          return {
            data: {
              id: "ses_reset",
              title: "Tab 1",
              time: { created: 1, updated: 2 },
              metadata: storedMetadata,
            },
          }
        },
      },
    }
    const service = {
      getClient: () => client,
      getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
      getServerInfo: () => null,
      getConnectionError: () => null,
      resolveEventSessionId: () => undefined,
    }
    const provider = new KiloProvider({} as never, service as never, context as never)
    const posted: Array<Record<string, unknown>> = []
    provider.postMessage = (message) => void posted.push(message as Record<string, unknown>)

    const fetchCalls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input))
      return Response.json({})
    }) as typeof fetch

    try {
      await (
        provider as unknown as {
          handleSetSessionIndexing: (sid: string, indexing: null) => Promise<void>
        }
      ).handleSetSessionIndexing("ses_reset", null)

      expect(fetchCalls).toEqual([])
      expect(posted).toContainEqual(
        expect.objectContaining({
          type: "indexingStatusLoaded",
          clearSessionID: "ses_reset",
          status: expect.objectContaining({ state: "Disabled" }),
        }),
      )
    } finally {
      globalThis.fetch = original
    }
  })
})
