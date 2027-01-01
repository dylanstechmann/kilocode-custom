import { describe, expect, it } from "bun:test"
import * as path from "node:path"
import { VECTOR_DB_CACHE_KEY } from "../../src/kilo-provider/vector-db-cache"
import { buildFleetRequestBody, scheduleVectorDbRefresh } from "../../src/kilo-provider/vector-db-fleet"
import type { FleetJobSnapshot } from "../../webview-ui/src/types/messages/extension-messages"

// vscode mock is provided by the shared preload (tests/setup/vscode-mock.ts)
const { KiloProvider } = await import("../../src/KiloProvider")

type FleetInternals = {
  handleIndexingAndGlobeMessage: (message: Record<string, unknown>) => Promise<boolean>
  handleVectorDatabaseFleet: (message: Record<string, unknown>) => Promise<void>
  handleRequestVectorDatabases: (notice?: { message?: string; error?: string }) => Promise<void>
  resolveVectorDbRoot: () => Promise<{ baseUrl: string; auth: string; root: string } | null>
  vectorDbRefreshTimers: Set<ReturnType<typeof setTimeout>>
  vectorDbPollInFlight: Promise<void> | null
}

function dbRow(extra: Record<string, unknown> = {}) {
  return {
    id: "folder-a",
    name: "pkg-a",
    kind: "unit",
    workspacePath: "/repo/packages/a",
    includePaths: ["packages/a"],
    provider: "openrouter",
    modelId: "qwen/qwen3-embedding-8b",
    dimension: 4096,
    diskBytes: 1000,
    chunkCount: 50,
    fileCount: 10,
    complete: true,
    isWholeWorkspace: false,
    inWorkspace: true,
    workerLoaded: false,
    running: false,
    status: { state: "Complete", message: "Indexed (50 chunks)", processedFiles: 10, totalFiles: 10, percent: 100 },
    ...extra,
  }
}

function jobSnap(): FleetJobSnapshot {
  return {
    id: "fleet-job-1",
    workspaceRoot: "/repo",
    profile: { provider: "openrouter", modelId: "qwen/qwen3-embedding-8b", dimension: 4096 },
    action: "index",
    trigger: "manual",
    state: "running",
    startedAt: 10,
    updatedAt: 20,
    totalFolders: 2,
    completedFolders: 0,
    queuedPriority: 1,
    queuedBackground: 1,
    activeFolderCount: 0,
    active: [],
    priorityPaths: ["packages/a"],
    reclaimedBytes: 0,
    removedFiles: 0,
    removedChunks: 0,
    failed: 0,
    errors: [],
    includeRootFallback: false,
  }
}

function makeFixture() {
  const mem = new Map<string, unknown>()
  const globalState = {
    get: <T>(key: string) => mem.get(key) as T | undefined,
    update: async (key: string, value: unknown) => {
      if (value === undefined) mem.delete(key)
      else mem.set(key, value)
    },
  }
  const context = { globalState }
  const service = {
    getServerConfig: () => ({ baseUrl: "http://127.0.0.1:9999", password: "secret" }),
    getClient: () => ({ kilo: { profile: async () => ({ data: null }) } }),
  }
  const provider = new KiloProvider({} as never, service as never, context as never)
  const messages: Array<Record<string, unknown>> = []
  provider.postMessage = (message) => void messages.push(message as Record<string, unknown>)
  const globe = provider as unknown as FleetInternals
  globe.resolveVectorDbRoot = async () => ({
    baseUrl: "http://127.0.0.1:9999",
    auth: "dGVzdA==",
    root: path.resolve("/repo"),
  })
  const loaded = () => messages.filter((m) => m.type === "vectorDatabasesLoaded")
  return { provider, globe, messages, loaded, mem }
}

describe("KiloProvider vectorDatabaseFleet handler", () => {
  it("routes vectorDatabaseFleet via handleIndexingAndGlobeMessage and POSTs flat JSON body with auth and 15s signal", async () => {
    const f = makeFixture()
    const originalFetch = globalThis.fetch
    const calls: Array<{
      url: string
      method: string
      headers: Record<string, string>
      body?: Record<string, unknown>
      hasSignal: boolean
    }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET"
      calls.push({
        url: String(input),
        method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        hasSignal: Boolean(init?.signal),
      })
      if (method === "POST") {
        return Response.json({
          ok: true,
          message: "Queued indexing for 2 folders.",
          workspacePath: path.resolve("/repo"),
          lancedbDirectory: "/tmp/lance-test",
          totalDiskBytes: 999999,
          workspaceDiskBytes: 1200,
          snapshotDiskBytes: 0,
          externalDiskBytes: 800,
          reclaimableBytes: 5,
          databases: [
            dbRow({ diskBytes: 1200, reclaimableBytes: 5 }),
            dbRow({
              id: "ext",
              inWorkspace: false,
              isWholeWorkspace: false,
              workspacePath: "/outside/ext",
              includePaths: [],
              diskBytes: 800,
            }),
          ],
          fleet: [jobSnap()],
          activeMaintenanceCount: 3,
          maintenance: { running: 1, queued: 2, items: [] },
          job: jobSnap(),
        })
      }
      return Response.json({
        workspacePath: path.resolve("/repo"),
        lancedbDirectory: "/tmp/lance-test",
        totalDiskBytes: 2000,
        databases: [dbRow({ diskBytes: 1200 })],
      })
    }) as typeof fetch

    try {
      const handled = await f.globe.handleIndexingAndGlobeMessage({
        type: "vectorDatabaseFleet",
        action: "index",
        priorityPaths: ["packages/a"],
        includePaths: [],
        includeRootFallback: false,
        bogusExtraField: "drop-me",
      })
      expect(handled).toBe(true)
      const posts = calls.filter((c) => c.method === "POST")
      expect(posts).toHaveLength(1)
      expect(posts[0]!.url).toBe("http://127.0.0.1:9999/indexing/databases/fleet")
      expect(posts[0]!.headers.Authorization).toBe("Basic dGVzdA==")
      expect(posts[0]!.headers["Content-Type"]).toBe("application/json")
      expect(decodeURIComponent(posts[0]!.headers["x-kilo-directory"]!)).toBe(path.resolve("/repo"))
      expect(posts[0]!.hasSignal).toBe(true)
      expect(posts[0]!.body).toEqual({
        action: "index",
        priorityPaths: ["packages/a"],
        includeRootFallback: false,
      })
      expect("bogusExtraField" in posts[0]!.body!).toBe(false)
      expect("includePaths" in posts[0]!.body!).toBe(false)
      expect(f.globe.vectorDbRefreshTimers.size).toBe(2)

      const last = f.loaded().at(-1)!
      expect(last.error).toBeUndefined()
      expect(last.message).toBe("Queued indexing for 2 folders.")
      expect(last.totalDiskBytes).toBe(2000)
      expect(last.workspaceDiskBytes).toBe(1200)
      expect(last.externalDiskBytes).toBe(800)
      expect(last.reclaimableBytes).toBe(5)
      expect(last.fleet).toEqual([jobSnap()])
      expect(last.maintenance).toEqual({ running: 1, queued: 2, items: [] })
      expect(last.activeMaintenanceCount).toBe(3)
      expect(last.job).toEqual(jobSnap())
      expect((last.databases as unknown[])[0]).toMatchObject({ id: "folder-a" })
    } finally {
      f.globe.vectorDbRefreshTimers.forEach((t) => clearTimeout(t))
      f.globe.vectorDbRefreshTimers.clear()
      globalThis.fetch = originalFetch
    }
  })

  it("never POSTs unknown/card-only actions to /fleet and never defaults to index", async () => {
    const f = makeFixture()
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${String(input)}`)
      return Response.json({ workspacePath: "/repo", lancedbDirectory: "/tmp/lance", totalDiskBytes: 0, databases: [] })
    }) as typeof fetch
    try {
      for (const action of ["delete", "start", "bogus", undefined]) {
        const handled = await f.globe.handleIndexingAndGlobeMessage({ type: "vectorDatabaseFleet", action })
        expect(handled).toBe(true)
      }
      expect(urls.every((u) => u.startsWith("GET "))).toBe(true)
      expect(urls.some((u) => u.includes("/fleet"))).toBe(false)
      expect(f.loaded().every((m) => typeof m.error === "string" && (m.error as string).includes("Unsupported"))).toBe(
        true,
      )
      expect(f.globe.vectorDbRefreshTimers.size).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("posts disconnected message without fetching when backend target is null and cleans timers on clear", async () => {
    const f = makeFixture()
    f.globe.resolveVectorDbRoot = async () => null
    const originalFetch = globalThis.fetch
    let fetchCount = 0
    globalThis.fetch = (async () => {
      fetchCount += 1
      return Response.json({})
    }) as unknown as typeof fetch
    try {
      await f.globe.handleIndexingAndGlobeMessage({ type: "vectorDatabaseFleet", action: "cancel" })
      expect(fetchCount).toBe(0)
      expect(f.loaded()).toHaveLength(1)
      expect(f.loaded()[0]!.error).toBe("Server is not connected yet.")
      expect(f.globe.vectorDbRefreshTimers.size).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("scheduleVectorDbRefresh runs delayed refreshes, removes handles, and dispose clears remaining timers", async () => {
    const f = makeFixture()
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    const scheduled: Array<{ id: ReturnType<typeof setTimeout>; ms: number; fn: () => void }> = []
    const clearedIds = new Set<ReturnType<typeof setTimeout>>()
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === 3000 || ms === 10_000) {
        const id = { fake: true, ms } as unknown as ReturnType<typeof setTimeout>
        scheduled.push({ id, ms, fn: () => fn() })
        return id
      }
      return origSetTimeout(fn as (...a: unknown[]) => void, ms, ...args)
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id) clearedIds.add(id)
    }) as typeof clearTimeout

    const originalFetch = globalThis.fetch
    let getCount = 0
    globalThis.fetch = (async () => {
      getCount += 1
      return Response.json({ workspacePath: "/repo", lancedbDirectory: "/tmp/lance", totalDiskBytes: 0, databases: [] })
    }) as unknown as typeof fetch

    try {
      scheduleVectorDbRefresh(f.globe.vectorDbRefreshTimers, () => f.globe.handleRequestVectorDatabases())
      expect(scheduled.map((s) => s.ms)).toEqual([3000, 10_000])
      expect(f.globe.vectorDbRefreshTimers.size).toBe(2)

      scheduled[0]!.fn()
      await new Promise((resolve) => origSetTimeout(resolve, 10))
      expect(f.globe.vectorDbRefreshTimers.size).toBe(1)
      expect(getCount).toBe(1)

      // Simulate provider dispose cleanup path via private clearVectorDbRefreshTimers.
      const clearFn = (f.provider as unknown as { clearVectorDbRefreshTimers: () => void }).clearVectorDbRefreshTimers
      clearFn.call(f.provider)
      expect(f.globe.vectorDbRefreshTimers.size).toBe(0)
      expect(clearedIds.has(scheduled[1]!.id)).toBe(true)
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      globalThis.fetch = originalFetch
    }
  })

  it("handleRequestVectorDatabases forwards canonical fleet/maintenance fields and writeVectorDbCache stores v2", async () => {
    const f = makeFixture()
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json({
        workspacePath: path.resolve("/repo"),
        lancedbDirectory: "/tmp/lance-test",
        totalDiskBytes: 1000,
        databases: [dbRow()],
        fleet: [jobSnap()],
        maintenance: { running: 0, queued: 0, items: [] },
        activeMaintenanceCount: 0,
      })) as unknown as typeof fetch
    try {
      await f.globe.handleRequestVectorDatabases()
      const msg = f.loaded().at(-1)!
      expect(msg.fleet).toEqual([jobSnap()])
      expect(msg.maintenance).toEqual({ running: 0, queued: 0, items: [] })
      expect(msg.activeMaintenanceCount).toBe(0)
      const stored = f.mem.get(VECTOR_DB_CACHE_KEY) as { version: number }
      expect(stored.version).toBe(2)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("buildFleetRequestBody strips non-fleet and non-normalized fields", () => {
    expect(buildFleetRequestBody({ action: "start" })).toBeNull()
    expect(
      buildFleetRequestBody({
        action: "clean",
        includePaths: [".", "../x", "packages/a"],
        model: "  m  ",
        dimension: 1024,
        includeRootFallback: true,
      }),
    ).toEqual({
      ok: true,
      body: {
        action: "clean",
        includePaths: ["packages/a"],
        model: "m",
        dimension: 1024,
        includeRootFallback: true,
      },
    })
    expect(buildFleetRequestBody({ action: "index", includePaths: ["../outside"] })).toEqual({
      ok: false,
      error: "No matching folders for the selected includePaths.",
    })
    expect(buildFleetRequestBody({ action: "index", priorityPaths: ["../outside"] })).toEqual({
      ok: false,
      error: "No matching folders for the selected priorityPaths.",
    })
  })

  it("rejects invalid non-empty includePaths or priorityPaths without POSTing a fleet request", async () => {
    const f = makeFixture()
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${String(input)}`)
      return Response.json({ workspacePath: "/repo", lancedbDirectory: "/tmp/lance", totalDiskBytes: 0, databases: [] })
    }) as typeof fetch
    try {
      for (const paths of [{ includePaths: ["../outside"] }, { priorityPaths: ["../outside"] }]) {
        await f.globe.handleIndexingAndGlobeMessage({ type: "vectorDatabaseFleet", action: "index", ...paths })
      }
      expect(urls.some((url) => url.startsWith("POST ") && url.includes("/fleet"))).toBe(false)
      const errors = f.loaded().map((message) => message.error)
      expect(errors).toContain("No matching folders for the selected includePaths.")
      expect(errors).toContain("No matching folders for the selected priorityPaths.")
      expect(f.globe.vectorDbRefreshTimers.size).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
