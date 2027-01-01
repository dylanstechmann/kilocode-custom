import { describe, expect, it } from "bun:test"
import * as path from "node:path"
import {
  VECTOR_DB_CACHE_KEY,
  computeVectorDbTotals,
  readVectorDbCache,
  writeVectorDbCache,
} from "../../src/kilo-provider/vector-db-cache"
import type { VectorDatabaseEntry } from "../../webview-ui/src/types/messages/extension-messages"

const MiB = 1024 * 1024
const GiB = 1024 * 1024 * 1024

function memStore(initial: Record<string, unknown> = {}) {
  const map = new Map<string, unknown>(Object.entries(initial))
  return {
    map,
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined
    },
    async update(key: string, value: unknown) {
      if (value === undefined) map.delete(key)
      else map.set(key, value)
    },
  }
}

function row(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "unit:pkg-a",
    name: "pkg-a",
    kind: "unit",
    workspacePath: "/repo/packages/a",
    includePaths: ["packages/a"],
    provider: "openrouter",
    modelId: "qwen/qwen3-embedding-8b",
    dimension: 4096,
    diskBytes: 100 * MiB,
    chunkCount: 500,
    fileCount: 25,
    complete: true,
    isWholeWorkspace: false,
    inWorkspace: true,
    updatedAt: 1_700_000_000_000,
    ...extra,
  }
}

describe("vector-db-cache v1->v2 migration and sanitization", () => {
  it("accepts version 1 cache entries, backfills safe defaults, and writes version 2 on next write", async () => {
    const root = path.resolve("/repo")
    const v1RootRow = row({
      id: "root-db",
      isWholeWorkspace: undefined,
      inWorkspace: undefined,
      updatedAt: undefined,
      includePaths: [],
      workspacePath: "/repo",
      isWholeWorkspaceBackup: undefined,
    })
    delete v1RootRow.isWholeWorkspace
    delete v1RootRow.inWorkspace
    delete v1RootRow.updatedAt
    const v1FolderRow = row({ id: "folder-db" })
    delete v1FolderRow.isWholeWorkspace
    delete v1FolderRow.inWorkspace
    delete v1FolderRow.updatedAt

    const store = memStore({
      [VECTOR_DB_CACHE_KEY]: {
        version: 1,
        roots: {
          [root]: {
            root,
            savedAt: 1_700_000_000_123,
            lancedbDirectory: "/tmp/lance",
            databases: [v1RootRow, v1FolderRow],
          },
        },
      },
    })

    const cached = readVectorDbCache(store, root)
    expect(cached).not.toBeNull()
    const rootEntry = cached!.databases.find((d) => d.id === "root-db")!
    expect(rootEntry.isWholeWorkspace).toBe(true)
    expect(rootEntry.inWorkspace).toBe(true)
    expect(rootEntry.updatedAt).toBe(1_700_000_000_123)
    expect(rootEntry.running).toBe(false)
    expect(rootEntry.workerLoaded).toBe(false)

    const folderEntry = cached!.databases.find((d) => d.id === "folder-db")!
    expect(folderEntry.isWholeWorkspace).toBe(false)
    expect(cached!.totalDiskBytes).toBe(
      cached!.workspaceDiskBytes + cached!.snapshotDiskBytes + cached!.externalDiskBytes,
    )

    await writeVectorDbCache(store, root, { lancedbDirectory: "/tmp/lance", databases: cached!.databases })
    const persisted = store.map.get(VECTOR_DB_CACHE_KEY) as { version: number }
    expect(persisted.version).toBe(2)
  })

  it("preserves v2 canonical fields across write/read and strips secrets/worker liveness", async () => {
    const store = memStore()
    const source: VectorDatabaseEntry = {
      ...(row() as unknown as VectorDatabaseEntry),
      isWholeWorkspace: false,
      inWorkspace: true,
      complete: false,
      updatedAt: 1_700_000_123_456,
      workerLoaded: true,
      running: true,
      partialReason: "3 batches failed",
      incompleteFiles: 3,
      lastScanError: "last batch error",
      hashCacheCount: 88,
      reclaimableBytes: 2.5 * GiB,
      lastCompactedAt: 1_700_000_000_000,
      lastReclaimedBytes: GiB,
      constituentIds: ["c1", "c2"],
      dbPath: "/data/a.lance",
      status: { state: "In Progress", message: "Indexing live", processedFiles: 10, totalFiles: 25, percent: 40 },
    }
    await writeVectorDbCache(store, "/repo", {
      lancedbDirectory: "/tmp/lance",
      databases: [
        {
          ...source,
          apiKey: "SECRET_TOKEN",
          vector: [0.1, 0.2],
          chunks: ["code"],
        },
      ],
    })
    const rawText = JSON.stringify(store.map.get(VECTOR_DB_CACHE_KEY))
    expect(rawText).not.toContain("SECRET_TOKEN")
    expect(rawText).not.toContain("apiKey")
    expect(rawText).not.toContain("In Progress")
    expect(rawText).not.toContain('"running":true')
    expect(rawText).not.toContain('"workerLoaded":true')

    const cached = readVectorDbCache(store, "/repo")!
    expect(cached.workspaceDiskBytes).toBe(100 * MiB)
    expect(cached.totalDiskBytes).toBe(100 * MiB)
    expect(cached.snapshotDiskBytes).toBe(0)
    expect(cached.externalDiskBytes).toBe(0)
    expect(cached.reclaimableBytes).toBe(2.5 * GiB)
    const d = cached.databases[0]!
    expect(d.isWholeWorkspace).toBe(false)
    expect(d.inWorkspace).toBe(true)
    expect(d.updatedAt).toBe(1_700_000_123_456)
    expect(d.running).toBe(false)
    expect(d.workerLoaded).toBe(false)
    expect(d.partialReason).toBe("3 batches failed")
    expect(d.incompleteFiles).toBe(3)
    expect(d.lastScanError).toBe("last batch error")
    expect(d.hashCacheCount).toBe(88)
    expect(d.reclaimableBytes).toBe(2.5 * GiB)
    expect(d.lastCompactedAt).toBe(1_700_000_000_000)
    expect(d.lastReclaimedBytes).toBe(GiB)
    expect(d.constituentIds).toEqual(["c1", "c2"])
    expect(d.status.message).toBe("Partial index (500 chunks, 3 failed to embed, resumable)")
  })

  it("preserves explicit external inWorkspace=false on v2 roundtrip and excludes it from reclaimable totals", async () => {
    const store = memStore()
    await writeVectorDbCache(store, "/repo", {
      lancedbDirectory: "/tmp/lance",
      databases: [
        row({
          id: "ext",
          dbPath: "/ext/db.lance",
          inWorkspace: false,
          isWholeWorkspace: false,
          reclaimableBytes: 999 * MiB,
          diskBytes: 200 * MiB,
        }),
        row({ id: "in", dbPath: "/in/db.lance", inWorkspace: true, reclaimableBytes: 30 * MiB, diskBytes: 100 * MiB }),
      ],
    })
    const cached = readVectorDbCache(store, "/repo")!
    const ext = cached.databases.find((d) => d.id === "ext")!
    expect(ext.inWorkspace).toBe(false)
    expect(ext.isWholeWorkspace).toBe(false)
    expect(cached.externalDiskBytes).toBe(200 * MiB)
    expect(cached.workspaceDiskBytes).toBe(100 * MiB)
    expect(cached.reclaimableBytes).toBe(30 * MiB)
  })

  it("rejects unsupported versions and corrupt v1/v2 payloads", () => {
    const root = path.resolve("/repo")
    const entry = { root, savedAt: Date.now(), lancedbDirectory: "/tmp/lance", databases: [row()] }
    for (const bad of [
      { version: 0, roots: { [root]: entry } },
      { version: 3, roots: { [root]: entry } },
      { version: 1, roots: { [root]: { ...entry, root: "/other" } } },
      { version: 2, roots: { [root]: { ...entry, databases: [{ garbage: true }] } } },
    ]) {
      const store = memStore({ [VECTOR_DB_CACHE_KEY]: bad })
      expect(readVectorDbCache(store, root)).toBeNull()
    }
  })

  it("computeVectorDbTotals sums disjoint workspace/snapshot/external to total with dbPath dedupe", () => {
    const totals = computeVectorDbTotals([
      { id: "u1", kind: "unit", inWorkspace: true, diskBytes: 10, reclaimableBytes: 4, dbPath: "/a.lance" },
      { id: "u1-dup", kind: "unit", inWorkspace: true, diskBytes: 10, reclaimableBytes: 4, dbPath: "/a.lance" },
      { id: "p1", kind: "physical", inWorkspace: true, diskBytes: 20, reclaimableBytes: 50, dbPath: "/snap.lance" },
      { id: "e1", kind: "unit", inWorkspace: false, diskBytes: 30, reclaimableBytes: 99, dbPath: "/ext.lance" },
      { id: "v1", kind: "virtual", diskBytes: 9999 },
    ])
    expect(totals).toEqual({
      totalDiskBytes: 60,
      workspaceDiskBytes: 10,
      snapshotDiskBytes: 20,
      externalDiskBytes: 30,
      reclaimableBytes: 4,
    })
    expect(totals.totalDiskBytes).toBe(totals.workspaceDiskBytes + totals.snapshotDiskBytes + totals.externalDiskBytes)
  })
})
