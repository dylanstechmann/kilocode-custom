import { describe, expect, it } from "bun:test"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import {
  SESSION_INDEXING_METADATA_KEY,
  compactSessionIndexing,
  equalSessionIndexing,
  parseSessionIndexing,
  sessionIndexing,
  updateSessionIndexing,
  withSessionIndexing,
} from "../../src/shared/session-indexing"
import {
  getSessionIndexing,
  getSessionIndexingRequest,
  hasSessionIndexingOverride,
  moveSessionIndexing,
  setSessionIndexing,
} from "../../webview-ui/src/context/session-indexing-state"
import { listWorkspaceSubfolders } from "../../src/kilo-provider/workspace-subfolders"
import { sessionToWebview } from "../../src/kilo-provider-utils"
import { configUnsetPaths, pruneConfigSet } from "../../webview-ui/src/utils/config-utils"

describe("session-indexing shared helpers", () => {
  it("parses valid overrides, normalizes includePaths, and drops restricted/invalid fields", () => {
    const parsed = parseSessionIndexing({
      enabled: true,
      provider: "openrouter",
      model: "  openai/text-embedding-3-small  ",
      dimension: 1536,
      vectorStore: "lancedb",
      lancedbDirectory: "  /tmp/lancedb  ",
      qdrantUrl: "http://evil.invalid:6333",
      openrouterSpecificProvider: "  deepinfra ",
      includePaths: ["./app-b/", "app-a", "../escape", "app-a/sub"],
      fileExtensions: [".ts", "tsx", "bad ext"],
      searchMinScore: 0.35,
      searchMaxResults: 25,
      embeddingBatchSize: 32,
      scannerMaxBatchRetries: 2,
      watcherDebounceMs: 2000,
      watcherMode: "manual",
    })
    expect(parsed).toEqual({
      enabled: true,
      provider: "openrouter",
      model: "openai/text-embedding-3-small",
      dimension: 1536,
      vectorStore: "lancedb",
      openrouterSpecificProvider: "deepinfra",
      includePaths: ["app-a", "app-b"],
      fileExtensions: [".ts", ".tsx"],
      searchMinScore: 0.35,
      searchMaxResults: 25,
      embeddingBatchSize: 32,
      scannerMaxBatchRetries: 2,
      watcherDebounceMs: 2000,
      watcherMode: "manual",
    })
  })

  it("preserves explicit null clear sentinels in compactSessionIndexing while stripping non-clearable nulls", () => {
    const compacted = compactSessionIndexing({
      enabled: null as unknown as boolean,
      provider: null,
      includePaths: null,
      model: null,
      dimension: null,
      vectorStore: null,
      openrouterSpecificProvider: null,
      fileExtensions: null,
      searchMinScore: null,
      searchMaxResults: null,
      embeddingBatchSize: null,
      scannerBatchConcurrency: null,
      scannerMaxBatchRetries: null,
      watcherDebounceMs: null,
      watcherMode: null,
    })
    expect(compacted).toEqual({
      model: null,
      dimension: null,
      vectorStore: null,
      openrouterSpecificProvider: null,
      fileExtensions: null,
      searchMinScore: null,
      searchMaxResults: null,
      embeddingBatchSize: null,
      scannerBatchConcurrency: null,
      scannerMaxBatchRetries: null,
      watcherDebounceMs: null,
      watcherMode: null,
    })
    expect(compactSessionIndexing({ provider: null, includePaths: null })).toBeNull()
  })

  it("preserves explicit enabled false as an active per-tab override", () => {
    const parsed = parseSessionIndexing({ enabled: false })
    expect(parsed).toEqual({ enabled: false })
    expect(hasSessionIndexingOverride(parsed)).toBe(true)
  })

  it("preserves explicit empty includePaths array to override workspace default back to whole workspace", () => {
    const parsed = parseSessionIndexing({ includePaths: [] })
    expect(parsed).toEqual({ includePaths: [] })
    expect(compactSessionIndexing(parsed)).toEqual({ includePaths: [] })
    expect(hasSessionIndexingOverride(parsed)).toBe(true)
  })

  it("rejects invalid provider, dimension, and watcherMode values", () => {
    expect(
      parseSessionIndexing({
        provider: "nonexistent",
        dimension: -5,
        watcherMode: "fast",
      }),
    ).toBeNull()
  })

  it("writes and removes kilo.indexing in session metadata cleanly", () => {
    const next = withSessionIndexing({ existing: 1 }, { includePaths: ["pkg-a"], watcherMode: "manual" })
    expect(next).toEqual({
      existing: 1,
      [SESSION_INDEXING_METADATA_KEY]: { includePaths: ["pkg-a"], watcherMode: "manual" },
    })
    expect(sessionIndexing(next)).toEqual({ includePaths: ["pkg-a"], watcherMode: "manual" })

    const cleared = withSessionIndexing(next, null)
    expect(cleared).toEqual({ existing: 1 })
    expect(sessionIndexing(cleared)).toBeNull()
  })

  it("compares overrides semantically", () => {
    expect(equalSessionIndexing({ includePaths: ["a", "b"] }, { includePaths: ["b", "a"] })).toBe(true)
    expect(equalSessionIndexing({ includePaths: ["a"] }, { includePaths: ["b"] })).toBe(false)
    expect(equalSessionIndexing(null, {})).toBe(true)
  })

  it("skips session.update when metadata is unchanged and updates when changed", async () => {
    let updates = 0
    let storedMetadata: Record<string, unknown> | undefined = { other: true }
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

    await updateSessionIndexing({ client, sessionID: "ses_1", directory: "/ws", indexing: null })
    expect(updates).toBe(0)

    await updateSessionIndexing({
      client,
      sessionID: "ses_1",
      directory: "/ws",
      indexing: { includePaths: ["proj-a"], watcherMode: "manual" },
    })
    expect(updates).toBe(1)
    expect(storedMetadata?.[SESSION_INDEXING_METADATA_KEY]).toEqual({
      includePaths: ["proj-a"],
      watcherMode: "manual",
    })

    await updateSessionIndexing({
      client,
      sessionID: "ses_1",
      directory: "/ws",
      indexing: { includePaths: ["proj-a"], watcherMode: "manual" },
    })
    expect(updates).toBe(1)
  })
})

describe("session-indexing-state webview helpers", () => {
  it("resolves local overrides before session metadata and transfers draft selections on promotion", () => {
    const sessions = {
      ses_1: {
        id: "ses_1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        indexing: { includePaths: ["alpha"] },
      },
    }

    expect(getSessionIndexing({}, sessions, "ses_1")).toEqual({ includePaths: ["alpha"] })
    expect(getSessionIndexingRequest({}, "ses_1")).toBeUndefined()

    const draft = setSessionIndexing({}, "pending:1", { includePaths: ["beta"], watcherMode: "manual" })
    expect(getSessionIndexingRequest(draft, "pending:1")).toEqual({ includePaths: ["beta"], watcherMode: "manual" })

    const promoted = moveSessionIndexing(draft, "pending:1", "ses_2")
    expect(getSessionIndexingRequest(promoted, "pending:1")).toBeUndefined()
    expect(getSessionIndexing(promoted, sessions, "ses_2")).toEqual({
      includePaths: ["beta"],
      watcherMode: "manual",
    })
  })
})

describe("workspace subfolder discovery and config/webview projection", () => {
  it("lists sorted non-hidden, non-ignored top-level folders", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kilo-subfolders-"))
    try {
      await fs.mkdir(path.join(tmp, "zebra"))
      await fs.mkdir(path.join(tmp, "alpha"))
      await fs.mkdir(path.join(tmp, ".git"))
      await fs.mkdir(path.join(tmp, "node_modules"))
      await fs.mkdir(path.join(tmp, "dist"))
      await fs.writeFile(path.join(tmp, "README.md"), "# hi")

      const folders = await listWorkspaceSubfolders(tmp)
      expect(folders).toEqual(["alpha", "zebra"])
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it("projects kilo.indexing metadata into sessionToWebview", () => {
    const projected = sessionToWebview({
      id: "ses_1",
      title: "Test",
      time: { created: 1_700_000_000_000, updated: 1_700_000_000_000 },
      metadata: {
        [SESSION_INDEXING_METADATA_KEY]: {
          provider: "ollama",
          model: "nomic-embed-text",
          includePaths: ["svc-a"],
        },
      },
    } as any)
    expect(projected.indexing).toEqual({
      provider: "ollama",
      model: "nomic-embed-text",
      includePaths: ["svc-a"],
    })
  })

  it("preserves schema-valid indexing null overrides in pruneConfigSet and configUnsetPaths", () => {
    const patch = {
      indexing: {
        includePaths: null,
        watcherDebounceMs: null,
        watcherMode: null,
      },
    }
    expect(configUnsetPaths(patch)).toEqual([])
    expect(pruneConfigSet(patch)).toEqual(patch)
  })
})
