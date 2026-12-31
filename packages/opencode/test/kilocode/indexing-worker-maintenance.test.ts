import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, symlink } from "node:fs/promises"
import path from "node:path"
import { LanceDBVectorStore, computeLanceDBName } from "@kilocode/kilo-indexing/engine"
import { IndexingWorker, cancelUnit, maintainVector, searchVector } from "../../src/kilocode/indexing-worker-client"
import { tmpdir } from "../fixture/fixture"

const profile = { provider: "openai-compatible", modelId: "fixture-model", dimension: 3 } as const

function hooks(extra?: Partial<IndexingWorker.Hooks> & Pick<IndexingWorker.Hooks, "transport">): IndexingWorker.Hooks {
  return {
    status() {},
    telemetry() {},
    warning() {},
    log() {},
    failure() {},
    ...extra,
  }
}

function lanceConfig(baseUrl: string, lanceDir: string, cacheDir: string) {
  return {
    enabled: true,
    embedderProvider: "openai-compatible",
    vectorStoreProvider: "lancedb",
    modelId: profile.modelId,
    modelDimension: profile.dimension,
    openAiCompatibleBaseUrl: `${baseUrl}/v1`,
    lancedbVectorStoreDirectory: lanceDir,
    cacheDirectory: cacheDir,
    watcherMode: "manual",
  } as const
}

function sourceFn(name: string, mult: number): string {
  return [
    `export function ${name}(value: number) {`,
    `  const scaled = value * ${mult}`,
    `  const adjusted = scaled + ${mult * 7 + 11}`,
    "  return adjusted - scaled",
    "}",
    "",
  ].join("\n")
}

function vectorServer(opts?: { onBlock?: () => Promise<void> }) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (opts?.onBlock) await opts.onBlock()
      const body = (await req.json()) as { input: string | string[] }
      const input = Array.isArray(body.input) ? body.input : [body.input]
      return Response.json({
        object: "list",
        model: profile.modelId,
        data: input.map((_, index) => ({ object: "embedding", index, embedding: [0.1, 0.2, 0.3] })),
        usage: { prompt_tokens: 1, total_tokens: 1 },
      })
    },
  })
}

async function initComplete(
  driver: IndexingWorker.Driver,
  config: Parameters<IndexingWorker.Driver["init"]>[0],
  dir: string,
) {
  let seenComplete = false
  await driver.init(config)
  for (let i = 0; i < 200; i++) {
    const hits = await driver.search("alpha").catch(() => [])
    if (hits.length > 0) {
      seenComplete = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  if (!seenComplete) {
    throw new Error(`indexing did not produce searchable rows for ${dir}`)
  }
}

afterEach(() => {
  IndexingWorker.setDisposeTimeoutForTests()
})

test("offline maintainVector prunes and compacts on disk, leaves indexing_complete intact, and never writes sidecar", async () => {
  await using tmp = await tmpdir()
  const workspace = path.join(tmp.path, "ws")
  const lanceDir = path.join(tmp.path, "lancedb")
  const cacheDir = path.join(tmp.path, "cache")
  await mkdir(workspace, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  await Bun.write(path.join(workspace, "keep.ts"), "export const keep = 1\n")

  const store = new LanceDBVectorStore(workspace, 3, lanceDir, profile)
  await store.initialize()
  await store.upsertPoints([
    {
      id: "123e4567-e89b-12d3-a456-4266141740a1",
      vector: [0.1, 0.2, 0.3],
      payload: { filePath: "keep.ts", fileHash: "h1", codeChunk: "export const keep = 1", startLine: 1, endLine: 1 },
    },
    {
      id: "123e4567-e89b-12d3-a456-4266141740b2",
      vector: [0.1, 0.2, 0.3],
      payload: { filePath: "stale.ts", fileHash: "h2", codeChunk: "export const stale = 2", startLine: 1, endLine: 1 },
    },
  ])
  await store.markIndexingComplete()
  const dbPath = store.databasePath
  await store.close()

  const res = await maintainVector({
    operationId: "offline-maintain-1",
    dbPath,
    unitDir: workspace,
    prune: true,
    compact: true,
    retentionMs: 0,
  })
  expect(res.skipped).toBeUndefined()
  expect(res.removedFiles).toBe(1)
  expect(res.removedChunks).toBe(1)
  expect(res.beforeBytes).toBeGreaterThan(0)
  expect(res.reclaimedBytes).toBeGreaterThanOrEqual(0)
  // Worker is never the sidecar writer.
  expect(existsSync(path.join(cacheDir, "vector-db-maintenance.json"))).toBe(false)
  expect(existsSync(path.join(lanceDir, "vector-db-maintenance.json"))).toBe(false)

  // Default allowPartial=false proves indexing_complete remained "true".
  const hits = await searchVector({ dbPath, queryVector: [0.1, 0.2, 0.3], minScore: 0, maxResults: 10 })
  expect(hits.map((h) => h.payload?.filePath)).toEqual(["keep.ts"])

  // Namespace and module-level exports both work.
  const nsHits = await IndexingWorker.searchVector({
    dbPath,
    queryVector: [0.1, 0.2, 0.3],
    minScore: 0,
    maxResults: 10,
    expectedProfile: { provider: profile.provider, modelId: profile.modelId, dimension: 3 },
  })
  expect(nsHits.length).toBe(1)
  const wrongProfile = await IndexingWorker.searchVector({
    dbPath,
    queryVector: [0.1, 0.2, 0.3],
    minScore: 0,
    maxResults: 10,
    expectedProfile: { provider: profile.provider, modelId: "other-model", dimension: 3 },
  })
  expect(wrongProfile).toEqual([])

  const missingDb = path.join(tmp.path, "missing-db")
  const missing = await maintainVector({
    operationId: "offline-missing",
    dbPath: missingDb,
    unitDir: workspace,
    prune: true,
    compact: true,
  })
  expect(missing.skipped).toBe("not_indexed")
  expect(existsSync(missingDb)).toBe(false)
})

test("maintain timeout and best-effort cancelMaintain never poison maintenance chain or kill shared worker", async () => {
  await using tmp = await tmpdir()
  const workspace = path.join(tmp.path, "ws")
  await mkdir(workspace, { recursive: true })
  await Bun.write(path.join(workspace, "a.ts"), sourceFn("alpha", 2))

  const server = vectorServer()
  try {
    const key = `maint-sibling-${Date.now()}`
    const host = IndexingWorker.create(workspace, tmp.path, hooks(), key)
    try {
      await initComplete(
        host,
        lanceConfig(`http://127.0.0.1:${server.port}`, path.join(tmp.path, "lancedb"), path.join(tmp.path, "cache")),
        workspace,
      )
      const before = await host.search("alpha")
      expect(before.length).toBeGreaterThan(0)

      // Occupies global maintenance FIFO for ~1200ms while client times out after 60ms.
      const slow = maintainVector(
        {
          operationId: `slow-maintain-${Date.now()}`,
          dbPath: path.join(tmp.path, "unrelated-missing"),
          unitDir: workspace,
          prune: true,
          compact: true,
          testDelayMs: 1200,
        },
        { timeoutMs: 60 },
      )
      await expect(slow).rejects.toThrow()

      // Sibling host search RPC runs immediately on shared worker (maintenance is out-of-band and timeout did not teardown worker).
      const siblingHits = await host.search("alpha")
      expect(siblingHits.length).toBeGreaterThan(0)

      // A subsequent maintenance request on the global FIFO still completes (chain not poisoned).
      const after = await maintainVector(
        {
          operationId: `after-timeout-${Date.now()}`,
          dbPath: path.join(tmp.path, "still-missing"),
          unitDir: workspace,
          prune: true,
          compact: true,
        },
        { timeoutMs: 5_000 },
      )
      expect(after.skipped).toBe("not_indexed")

      // searchVector on a missing database returns [] rather than erroring or creating directories.
      expect(
        await searchVector({
          dbPath: path.join(tmp.path, "no-such-db"),
          queryVector: [0.1, 0.2, 0.3],
          minScore: 0,
          maxResults: 5,
        }),
      ).toEqual([])

      // Legacy __test_delay__ operationId prefix is inert; only explicit bounded testDelayMs drives delay.
      const magicStart = Date.now()
      const legacy = await maintainVector(
        {
          operationId: "__test_delay__:1500",
          dbPath: path.join(tmp.path, "magic-prefix-missing"),
          unitDir: workspace,
          prune: true,
          compact: true,
        },
        { timeoutMs: 5_000 },
      )
      expect(legacy.skipped).toBe("not_indexed")
      expect(Date.now() - magicStart).toBeLessThan(1_000)

      const delayStart = Date.now()
      await maintainVector(
        {
          operationId: `bounded-delay-${Date.now()}`,
          dbPath: path.join(tmp.path, "bounded-delay-missing"),
          unitDir: workspace,
          prune: true,
          compact: true,
          testDelayMs: 150,
        },
        { timeoutMs: 5_000 },
      )
      expect(Date.now() - delayStart).toBeGreaterThanOrEqual(120)
    } finally {
      await host.dispose()
    }
  } finally {
    server.stop(true)
  }
})

test("live maintainVector uses live manager tables/cache, skips scan_in_progress, and cancelUnit cancels only target unit", async () => {
  await using tmp = await tmpdir()
  const leftDir = path.join(tmp.path, "left")
  const rightDir = path.join(tmp.path, "right")
  const lanceDir = path.join(tmp.path, "lancedb")
  await mkdir(leftDir, { recursive: true })
  await mkdir(rightDir, { recursive: true })
  await Bun.write(path.join(leftDir, "keep.ts"), sourceFn("alpha", 2))
  await Bun.write(path.join(leftDir, "gone.ts"), sourceFn("beta", 3))
  await Bun.write(path.join(rightDir, "right.ts"), sourceFn("gamma", 4))

  let blockLeftEmbeds = false
  const leftGate = Promise.withResolvers<void>()
  const leftGateEntered = Promise.withResolvers<void>()
  const server = vectorServer()

  const leftKey = `unit-left-${Date.now()}`
  const rightKey = `unit-right-${Date.now()}`
  const leftFailures: unknown[] = []
  const left = IndexingWorker.create(
    leftDir,
    tmp.path,
    hooks({
      failure(err) {
        leftFailures.push(err)
      },
      transport: {
        async beforeEmbedding() {
          if (!blockLeftEmbeds) return
          leftGateEntered.resolve()
          await leftGate.promise
        },
      },
    }),
    leftKey,
  )
  const right = IndexingWorker.create(rightDir, tmp.path, hooks(), rightKey)

  try {
    const leftCfg = lanceConfig(`http://127.0.0.1:${server.port}`, lanceDir, path.join(tmp.path, "cache-left"))
    const rightCfg = lanceConfig(`http://127.0.0.1:${server.port}`, lanceDir, path.join(tmp.path, "cache-right"))
    await initComplete(left, leftCfg, leftDir)
    await initComplete(right, rightCfg, rightDir)

    const leftDbPath = path.join(lanceDir, computeLanceDBName(leftDir, profile))

    // 1. Live maintenance prunes deleted file `gone.ts` from live table without closing live store or touching completion flag.
    await rm(path.join(leftDir, "gone.ts"), { force: true })
    const liveRes = await IndexingWorker.maintainVector({
      operationId: `live-maint-${Date.now()}`,
      dbPath: leftDbPath,
      unitDir: leftDir,
      prune: true,
      compact: true,
      retentionMs: 0,
    })
    expect(liveRes.skipped).toBeUndefined()
    expect(liveRes.removedFiles).toBe(1)
    expect(liveRes.removedChunks).toBeGreaterThanOrEqual(1)

    // Live manager still open and functional: search on `left` excludes deleted `gone.ts` and store was not closed.
    const remaining = await left.search("alpha")
    expect(remaining.some((h) => h.payload?.filePath === "gone.ts")).toBe(false)
    expect(remaining.some((h) => h.payload?.filePath === "keep.ts")).toBe(true)
    // Sidecar not written into lance directory by worker.
    expect(existsSync(path.join(lanceDir, "vector-db-maintenance.json"))).toBe(false)

    // 2. While `left` is blocked mid-scan in beforeEmbedding, maintenance on `left` skips with scan_in_progress.
    await Bun.write(path.join(leftDir, "keep.ts"), sourceFn("alpha", 9))
    blockLeftEmbeds = true
    const rescanning = left.rescan!().catch(() => undefined)
    await leftGateEntered.promise

    const skipRes = await maintainVector({
      operationId: `scan-skip-${Date.now()}`,
      dbPath: leftDbPath,
      unitDir: leftDir,
      prune: true,
      compact: false,
    })
    expect(skipRes.skipped).toBe("scan_in_progress")
    expect(skipRes.removedFiles).toBe(0)

    // 3. cancelUnit(leftKey) cancels only left's scan and does not dispose either host; sibling `right` stays searchable.
    await cancelUnit(leftKey)
    await cancelUnit("nonexistent-unit-key") // missing key is a harmless no-op

    leftGate.resolve()
    await rescanning
    expect(leftFailures).toEqual([])

    // Left host was NOT disposed/retired by cancel: its manager is still registered in worker `managers`
    // (`rescan` returns Disabled status only when manager entry is missing), and its search service reports
    // Standby state guard rather than a closed/disposed store error.
    blockLeftEmbeds = false
    await new Promise((resolve) => setTimeout(resolve, 100))
    const leftRescanStatus = await left.rescan!()
    expect(leftRescanStatus.state).not.toBe("Disabled")
    const leftSearchErr = await left.search("alpha").then(
      () => undefined,
      (err: unknown) => err,
    )
    if (leftSearchErr) expect(String(leftSearchErr)).toContain("Code index is not ready for search")
    const rightHits = await right.search("gamma")
    expect(rightHits.length).toBeGreaterThan(0)
  } finally {
    leftGate.resolve()
    await Promise.all([left.dispose(), right.dispose()])
    server.stop(true)
  }
})

test("live maintainVector matches symlink dbPath alias to live manager (not offline path)", async () => {
  await using tmp = await tmpdir()
  const workspace = path.join(tmp.path, "ws")
  const lanceDir = path.join(tmp.path, "lancedb-real")
  const aliasLanceDir = path.join(tmp.path, "lancedb-alias")
  const workerRoot = path.join(tmp.path, "worker-root")
  await mkdir(workspace, { recursive: true })
  await mkdir(workerRoot, { recursive: true })
  await Bun.write(path.join(workspace, "keep.ts"), sourceFn("alpha", 2))
  await Bun.write(path.join(workspace, "stale.ts"), sourceFn("beta", 3))

  const server = vectorServer()
  const key = `symlink-live-${Date.now()}`
  const host = IndexingWorker.create(workspace, workerRoot, hooks(), key)
  try {
    await initComplete(host, lanceConfig(`http://127.0.0.1:${server.port}`, lanceDir, workerRoot), workspace)
    await symlink(lanceDir, aliasLanceDir, "dir")

    const realDbPath = path.join(lanceDir, computeLanceDBName(workspace, profile))
    const aliasDbPath = path.join(aliasLanceDir, computeLanceDBName(workspace, profile))
    expect(aliasDbPath).not.toBe(realDbPath)

    // Prune via symlink alias: worker must resolve live manager and sync its in-memory CacheManager.
    // Wait out any brief post-first-search scan teardown window (scan_in_progress early return).
    await rm(path.join(workspace, "stale.ts"), { force: true })
    let res: Awaited<ReturnType<typeof maintainVector>> | undefined
    for (let i = 0; i < 200; i++) {
      res = await maintainVector({
        operationId: `symlink-maint-${Date.now()}-${i}`,
        dbPath: aliasDbPath,
        unitDir: workspace,
        prune: true,
        compact: false,
      })
      if (res.skipped !== "scan_in_progress") break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(res?.skipped).toBeUndefined()
    expect(res!.removedFiles).toBe(1)

    const cacheFiles = (await readdir(workerRoot)).filter(
      (n) => n.startsWith("roo-index-cache-") && n.endsWith(".json"),
    )
    expect(cacheFiles.length).toBe(1)
    const cacheFile = path.join(workerRoot, cacheFiles[0]!)
    const keepAbs = path.join(workspace, "keep.ts")
    const beforeRaw = JSON.parse(await readFile(cacheFile, "utf-8")) as Record<string, string>
    const beforeHash = beforeRaw[keepAbs]

    // Force live CacheManager flush via a real file change + rescan; an offline maintenance run would have
    // left `stale.ts` in live in-memory hashes and this flush would resurrect its key in cache JSON.
    await Bun.write(path.join(workspace, "keep.ts"), sourceFn("alpha", 42))
    await host.rescan!()
    let updated = false
    for (let i = 0; i < 200; i++) {
      const raw = JSON.parse(await readFile(cacheFile, "utf-8")) as Record<string, string>
      if (raw[keepAbs] && raw[keepAbs] !== beforeHash) {
        expect(Object.keys(raw).some((k) => k.endsWith(`${path.sep}stale.ts`))).toBe(false)
        updated = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(updated).toBe(true)
  } finally {
    await host.dispose()
    server.stop(true)
  }
})

async function seedOfflineStore(
  workspace: string,
  lanceDir: string,
  rows: { id: string; filePath: string; codeChunk: string }[],
): Promise<string> {
  await mkdir(workspace, { recursive: true })
  await Bun.write(path.join(workspace, "keep.ts"), "export const keep = 1\n")
  const store = new LanceDBVectorStore(workspace, 3, lanceDir, profile)
  await store.initialize()
  await store.upsertPoints(
    rows.map((row) => ({
      id: row.id,
      vector: [0.1, 0.2, 0.3],
      payload: {
        filePath: row.filePath,
        fileHash: `hash-${row.id}`,
        codeChunk: row.codeChunk,
        startLine: 1,
        endLine: 1,
      },
    })),
  )
  await store.markIndexingComplete()
  const dbPath = store.databasePath
  await store.close()
  return dbPath
}

test("maintainVector external signal abort rejects promptly and leaves shared worker maintenance alive", async () => {
  await using tmp = await tmpdir()
  const workspace = path.join(tmp.path, "ws")
  const otherWorkspace = path.join(tmp.path, "ws-other")
  const dbPath = await seedOfflineStore(workspace, path.join(tmp.path, "lancedb"), [
    { id: "123e4567-e89b-12d3-a456-4266141740a1", filePath: "keep.ts", codeChunk: "export const keep = 1" },
    { id: "123e4567-e89b-12d3-a456-4266141740b2", filePath: "stale.ts", codeChunk: "export const stale = 2" },
  ])
  const otherDbPath = await seedOfflineStore(otherWorkspace, path.join(tmp.path, "lancedb-other"), [
    { id: "223e4567-e89b-12d3-a456-4266141740a1", filePath: "keep.ts", codeChunk: "export const keep = 1" },
    { id: "223e4567-e89b-12d3-a456-4266141740b2", filePath: "stale.ts", codeChunk: "export const stale = 2" },
  ])

  const ac = new AbortController()
  const abortTimer = setTimeout(() => ac.abort(new Error("stop now")), 30)
  const start = Date.now()
  try {
    await expect(
      maintainVector(
        {
          operationId: `ext-abort-maintain-${Date.now()}`,
          dbPath,
          unitDir: workspace,
          prune: true,
          compact: true,
          retentionMs: 0,
          testDelayMs: 1000,
        },
        { signal: ac.signal },
      ),
    ).rejects.toThrow("stop now")
  } finally {
    clearTimeout(abortTimer)
  }
  expect(Date.now() - start).toBeLessThan(500)

  // Shared worker is alive immediately: out-of-band searchVector does not wait on the 1000ms maintenance delay.
  const hits = await searchVector({ dbPath, queryVector: [0.1, 0.2, 0.3], minScore: 0, maxResults: 10 })
  expect(hits.map((h) => h.payload?.filePath).sort()).toEqual(["keep.ts", "stale.ts"])

  // Subsequent non-delayed maintenance on another seeded temp DB still executes on the shared worker FIFO.
  const after = await maintainVector(
    {
      operationId: `after-ext-abort-maintain-${Date.now()}`,
      dbPath: otherDbPath,
      unitDir: otherWorkspace,
      prune: true,
      compact: true,
      retentionMs: 0,
    },
    { timeoutMs: 10_000 },
  )
  expect(after.skipped).toBeUndefined()
  expect(after.removedFiles).toBe(1)
  const afterHits = await searchVector({
    dbPath: otherDbPath,
    queryVector: [0.1, 0.2, 0.3],
    minScore: 0,
    maxResults: 10,
  })
  expect(afterHits.map((h) => h.payload?.filePath)).toEqual(["keep.ts"])
}, 30_000)

test("pre-aborted signal rejects maintainVector and searchVector promptly without tearing down shared worker", async () => {
  await using tmp = await tmpdir()
  const workspace = path.join(tmp.path, "ws")
  const dbPath = await seedOfflineStore(workspace, path.join(tmp.path, "lancedb"), [
    { id: "323e4567-e89b-12d3-a456-4266141740a1", filePath: "keep.ts", codeChunk: "export const keep = 1" },
    { id: "323e4567-e89b-12d3-a456-4266141740b2", filePath: "stale.ts", codeChunk: "export const stale = 2" },
  ])

  const maintainStart = Date.now()
  await expect(
    maintainVector(
      {
        operationId: `pre-aborted-maintain-${Date.now()}`,
        dbPath,
        unitDir: workspace,
        prune: true,
        compact: true,
        retentionMs: 0,
      },
      { signal: AbortSignal.abort(new Error("already cancelled")) },
    ),
  ).rejects.toThrow("already cancelled")
  expect(Date.now() - maintainStart).toBeLessThan(500)

  // A subsequent non-aborted maintainVector still executes normally.
  const next = await maintainVector({
    operationId: `after-pre-aborted-maintain-${Date.now()}`,
    dbPath,
    unitDir: workspace,
    prune: true,
    compact: true,
    retentionMs: 0,
  })
  expect(next.skipped).toBeUndefined()
  expect(next.removedFiles).toBe(1)

  const searchStart = Date.now()
  await expect(
    searchVector(
      { dbPath, queryVector: [0.1, 0.2, 0.3], minScore: 0, maxResults: 10 },
      { signal: AbortSignal.abort(new Error("search already cancelled")) },
    ),
  ).rejects.toThrow("search already cancelled")
  expect(Date.now() - searchStart).toBeLessThan(500)

  // Subsequent searchVector and worker init still work: shared worker was never torn down.
  const hits = await searchVector({ dbPath, queryVector: [0.1, 0.2, 0.3], minScore: 0, maxResults: 10 })
  expect(hits.map((h) => h.payload?.filePath)).toEqual(["keep.ts"])

  const host = IndexingWorker.create(workspace, tmp.path, hooks(), `pre-aborted-init-${Date.now()}`)
  try {
    const status = await host.init({ enabled: false, embedderProvider: "openai" })
    expect(status.state).toBeDefined()
  } finally {
    await host.dispose()
  }
}, 30_000)

test("dispose timeout detaches only the hung host and leaves sibling hosts and new hosts working on shared worker", async () => {
  await using tmp = await tmpdir()
  const aDir = path.join(tmp.path, "unit-a")
  const bDir = path.join(tmp.path, "unit-b")
  await mkdir(aDir, { recursive: true })
  await mkdir(bDir, { recursive: true })
  await Bun.write(path.join(aDir, "a.ts"), sourceFn("alpha", 2))

  const server = vectorServer()
  const blockGate = Promise.withResolvers<void>()
  const enteredEmbed = Promise.withResolvers<void>()
  let blockNext = false
  const failuresA: unknown[] = []
  const warnLogs: string[] = []
  const failuresB: unknown[] = []

  const keyA = `dispose-timeout-a-${Date.now()}`
  const keyB = `dispose-timeout-b-${Date.now()}`
  const hostA = IndexingWorker.create(
    aDir,
    tmp.path,
    hooks({
      log(ev) {
        if (ev.level === "warn") warnLogs.push(ev.message)
      },
      failure(err) {
        failuresA.push(err)
      },
      transport: {
        async beforeEmbedding() {
          if (!blockNext) return
          enteredEmbed.resolve()
          await blockGate.promise
        },
      },
    }),
    keyA,
  )
  await Bun.write(path.join(bDir, "b.ts"), sourceFn("beta", 5))
  const hostB = IndexingWorker.create(
    bDir,
    tmp.path,
    hooks({
      failure(err) {
        failuresB.push(err)
      },
    }),
    keyB,
  )

  try {
    const lanceDir = path.join(tmp.path, "lancedb")
    const cfgA = lanceConfig(`http://127.0.0.1:${server.port}`, lanceDir, path.join(tmp.path, "cache-a"))
    const cfgB = lanceConfig(`http://127.0.0.1:${server.port}`, lanceDir, path.join(tmp.path, "cache-b"))
    await initComplete(hostA, cfgA, aDir)
    await initComplete(hostB, cfgB, bDir)

    // Wedge hostA on a manual rescan blocked in beforeEmbedding so worker's manager.dispose() hangs.
    await Bun.write(path.join(aDir, "a.ts"), sourceFn("alpha", 7))
    blockNext = true
    const rescanA = hostA.rescan!().catch(() => undefined)
    await enteredEmbed.promise

    IndexingWorker.setDisposeTimeoutForTests(100)
    // Must resolve cleanly (not reject) and not call failure(err) for the timeout.
    await hostA.dispose()
    expect(warnLogs.some((m) => m.includes("dispose timed out"))).toBe(true)
    expect(failuresA).toEqual([])
    expect(failuresB).toEqual([])

    // hostB is still connected to the SAME shared worker and remains fully functional.
    const bHits = await hostB.search("beta")
    expect(bHits.some((h) => h.payload?.filePath === "b.ts")).toBe(true)

    // A brand-new host on the shared worker can also initialize and dispose cleanly.
    const keyC = `dispose-timeout-c-${Date.now()}`
    const hostC = IndexingWorker.create(path.join(tmp.path, "unit-c"), tmp.path, hooks(), keyC)
    await hostC.init({ enabled: false, embedderProvider: "openai" })
    await hostC.dispose()

    // Timed-out maintenance + disposing remaining hosts still clean.
    blockNext = false
    blockGate.resolve()
    await rescanA
    await hostB.dispose()
  } finally {
    blockGate.resolve()
    blockNext = false
    await hostA.dispose()
    await hostB.dispose()
    server.stop(true)
  }
})
