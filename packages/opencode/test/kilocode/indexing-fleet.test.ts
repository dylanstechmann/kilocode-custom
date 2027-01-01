import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { computeCacheFilename, computeLanceDBName } from "@kilocode/kilo-indexing/engine"
import {
  BACKGROUND_AGE_PROMOTE_MS,
  MAINT_DEFER_DELAY_MS,
  MAINT_DEFERRAL_CAP,
  MAX_CONSECUTIVE_PRIORITY,
  buildFleetTarget,
  createIndexingFleet,
  enumerateFleetTargets,
  listWorkspaceFolderNames,
  type CreateIndexingFleetOptions,
  type FleetBridge,
  type FleetJobSnapshot,
  type FleetProfile,
  type FleetTarget,
} from "../../src/kilocode/indexing-fleet"

const TIMEOUT = 15_000
const profile: FleetProfile = { provider: "openai", modelId: "fleet-test-model", dimension: 16 }

type Gate<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void }
const newGate = <T>(): Gate<T> => Promise.withResolvers<T>()

async function waitFor(cond: () => boolean, label = "condition", turns = 5_000): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (cond()) return
    await Promise.resolve()
  }
  if (!cond()) throw new Error(`Timed out waiting for ${label}`)
}

type Fleet = ReturnType<typeof createIndexingFleet>

const tempDirs: string[] = []
const fleets: Fleet[] = []

const makeTempDir = async (prefix = "indexing-fleet-test-"): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  const resolved = await realpath(dir)
  tempDirs.push(resolved)
  return resolved
}

const makeRoot = async (folders: string[] = []): Promise<string> => {
  const root = await makeTempDir()
  await Promise.all(folders.map((rel) => mkdir(path.join(root, rel), { recursive: true })))
  return root
}

afterEach(async () => {
  const active = fleets.splice(0)
  await Promise.all(active.map((f) => f.dispose()))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  const dirs = tempDirs.splice(0)
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

type Clock = { now: () => number; advance: (ms: number) => void }

const makeClock = (start = 1_000_000): Clock => {
  let value = start
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms
    },
  }
}

type TimerEntry = { id: number; fn: () => void; ms: number; due: number; unrefed: boolean }
type TimerHandle = { entry: TimerEntry; unref: () => void }

const makeTimers = (clock: Clock) => {
  let nextId = 0
  const pending = new Map<number, TimerEntry>()
  const setTimer = (fn: () => void, ms: number): unknown => {
    nextId += 1
    const entry: TimerEntry = { id: nextId, fn, ms, due: clock.now() + Math.max(0, ms), unrefed: false }
    pending.set(entry.id, entry)
    const handle: TimerHandle = {
      entry,
      unref: () => {
        entry.unrefed = true
      },
    }
    return handle
  }
  const clearTimer = (h: unknown) => {
    const entry = (h as Partial<TimerHandle> | undefined)?.entry
    if (entry) pending.delete(entry.id)
  }
  const list = () => [...pending.values()].sort((a, b) => a.due - b.due || a.id - b.id)
  const runOne = (entry: TimerEntry) => {
    if (!pending.delete(entry.id)) return
    if (clock.now() < entry.due) clock.advance(entry.due - clock.now())
    entry.fn()
  }
  const advance = (ms: number) => {
    const target = clock.now() + ms
    for (let guard = 0; guard < 10_000; guard++) {
      const due = list().find((t) => t.due <= target)
      if (!due) break
      runOne(due)
    }
    if (clock.now() < target) clock.advance(target - clock.now())
  }
  return { setTimer, clearTimer, list, advance }
}

type ScanOpts = Parameters<FleetBridge["scan"]>[1]
type MaintOpts = Parameters<FleetBridge["maintain"]>[1]
type ScanRes = { state: string; message: string }
type MaintRes = {
  skipped?: "scan_in_progress" | "not_indexed" | "cancelled"
  reclaimedBytes: number
  removedFiles: number
  removedChunks: number
}

const okMaint = (reclaimedBytes = 0, removedFiles = 0, removedChunks = 0): MaintRes => ({
  reclaimedBytes,
  removedFiles,
  removedChunks,
})

const checkJobInvariant = (s: FleetJobSnapshot) => {
  expect(s.completedFolders + s.queuedPriority + s.queuedBackground + s.activeFolderCount).toBe(s.totalFolders)
  expect(s.errors.length).toBeLessThanOrEqual(20)
  expect(s.failed).toBeGreaterThanOrEqual(0)
  for (const e of s.errors) {
    expect(e.message.length).toBeLessThanOrEqual(300)
    expect(/[\u0000-\u001F\u007F]/.test(e.message)).toBe(false)
  }
  expect(s.activeFolderCount).toBe(s.active.filter((a) => a.relPath !== "").length)
  const rootInActive = s.active.some((a) => a.relPath === "")
  expect(rootInActive).toBe(s.includeRootFallback && s.rootFallbackState === "running")
  if (!s.includeRootFallback) expect(s.rootFallbackState).toBeUndefined()
  if (s.currentFolder !== undefined) expect(s.active[0]?.relPath).toBe(s.currentFolder)
}

const checkMaintenance = (fleet: Fleet) => {
  const m = fleet.getMaintenanceSnapshot()
  expect(m.items.length).toBe(m.queued + m.running)
  expect(m.running).toBe(m.items.filter((i) => i.state === "running").length)
  expect(m.queued).toBe(m.items.filter((i) => i.state === "queued").length)
  expect(m.items.slice(0, m.running).every((i) => i.state === "running")).toBe(true)
  expect(m.items.slice(m.running).every((i) => i.state === "queued")).toBe(true)
  if (m.running > 0) expect(m.current).toBe(m.items[0]?.dbPath)
  else expect(m.current).toBeUndefined()
  expect(fleet.activeMaintenanceCount()).toBe(m.queued + m.running)
  return m
}

const makeCoordinator = (
  opts: Partial<CreateIndexingFleetOptions> & Pick<CreateIndexingFleetOptions, "bridge">,
): Fleet => {
  const fleet = createIndexingFleet({
    ...opts,
    root: opts.root ?? path.join(os.tmpdir(), "fleet-coordinator-default-root"),
    profile: opts.profile ?? profile,
    autoMaintenance: opts.autoMaintenance ?? { enabled: false },
  })
  fleets.push(fleet)
  return fleet
}

const makeBridge = (
  handlers?: {
    scan?: (target: FleetTarget, opts: ScanOpts) => Promise<ScanRes>
    maintain?: (target: FleetTarget, opts: MaintOpts) => Promise<MaintRes>
  },
  onSample?: () => void,
) => {
  const scanCalls: Array<{ target: FleetTarget; opts: ScanOpts }> = []
  const maintainCalls: Array<{ target: FleetTarget; opts: MaintOpts }> = []
  const scanOrder: string[] = []
  const maintainOrder: string[] = []
  const stats = { scans: 0, peakScans: 0, maint: 0, peakMaint: 0, overlap: 0 }
  const byDir = new Map<string, { scans: number; maint: number }>()

  const bridge: FleetBridge = {
    async scan(target, opts) {
      scanCalls.push({ target, opts })
      scanOrder.push(target.relPath)
      const d = byDir.get(target.canonicalDir) ?? { scans: 0, maint: 0 }
      if (d.maint > 0) stats.overlap += 1
      d.scans += 1
      byDir.set(target.canonicalDir, d)
      stats.scans += 1
      stats.peakScans = Math.max(stats.peakScans, stats.scans)
      onSample?.()
      try {
        return await (handlers?.scan ? handlers.scan(target, opts) : { state: "Complete", message: "ok" })
      } finally {
        stats.scans -= 1
        d.scans -= 1
        onSample?.()
      }
    },
    async maintain(target, opts) {
      maintainCalls.push({ target, opts })
      maintainOrder.push(target.relPath)
      const d = byDir.get(target.canonicalDir) ?? { scans: 0, maint: 0 }
      if (d.scans > 0 || d.maint > 0) stats.overlap += 1
      d.maint += 1
      byDir.set(target.canonicalDir, d)
      stats.maint += 1
      stats.peakMaint = Math.max(stats.peakMaint, stats.maint)
      onSample?.()
      try {
        return await (handlers?.maintain ? handlers.maintain(target, opts) : okMaint(10, 1, 2))
      } finally {
        stats.maint -= 1
        d.maint -= 1
        onSample?.()
      }
    },
  }
  return { bridge, scanCalls, maintainCalls, scanOrder, maintainOrder, stats }
}

const targetsIn = (
  root: string,
  relPaths: string[],
  lanceDir = path.join(root, ".lance"),
  cacheDir = path.join(root, ".cache"),
) =>
  relPaths.map((rel) =>
    buildFleetTarget({ workspaceRoot: root, relPath: rel, profile, lancedbDir: lanceDir, cacheDirectory: cacheDir }),
  )

const findJob = (fleet: Fleet, id: string): FleetJobSnapshot => {
  const found = fleet.listJobs().find((j) => j.id === id)
  if (!found) throw new Error(`Job ${id} missing from listJobs()`)
  checkJobInvariant(found)
  return found
}

describe("indexing-fleet weighted fairness and priority promotion", () => {
  test(
    "weighted fairness serves 4 priority then 1 background over 20+ picks without starving lanes",
    async () => {
      const root = await makeRoot()
      const interleaved: FleetTarget[] = []
      for (let i = 0; i < 24; i++) {
        const pt = targetsIn(root, [`p/${i}`]).at(0)
        if (pt) interleaved.push(pt)
        if (i < 10) {
          const bt = targetsIn(root, [`b/${i}`]).at(0)
          if (bt) interleaved.push(bt)
        }
      }
      expect(interleaved.length).toBe(34)
      const fb = makeBridge()
      const fleet = makeCoordinator({ root, bridge: fb.bridge, scanConcurrency: 40 })
      const job = await fleet.startJob({ action: "index", targets: interleaved, priorityPaths: ["p"] })
      expect(job.totalFolders).toBe(34)
      expect(fb.scanOrder.length).toBe(34)
      expect(new Set(fb.scanOrder).size).toBe(34)

      for (let cycle = 0; cycle < 6; cycle++) {
        const slice = fb.scanOrder.slice(cycle * 5, cycle * 5 + 5)
        expect(slice.slice(0, MAX_CONSECUTIVE_PRIORITY).every((rel) => rel.startsWith("p/"))).toBe(true)
        expect(slice.at(4)?.startsWith("b/")).toBe(true)
      }
      let run = 0
      let maxRun = 0
      for (const rel of fb.scanOrder.slice(0, 30)) {
        run = rel.startsWith("p/") ? run + 1 : 0
        maxRun = Math.max(maxRun, run)
      }
      expect(maxRun).toBe(MAX_CONSECUTIVE_PRIORITY)
    },
    TIMEOUT,
  )

  test(
    "rule-4 fallback still picks priority when background items are blocked on notBefore despite consecutivePriority 4",
    async () => {
      const root = await makeRoot(["b", "p0", "p1", "p2", "p3", "p4"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      const hold = new Map<string, Gate<MaintRes>>()
      const fb = makeBridge({
        maintain: (target) => {
          if (target.relPath === "b") return Promise.resolve({ skipped: "scan_in_progress", ...okMaint() })
          const g = newGate<MaintRes>()
          hold.set(target.relPath, g)
          return g.promise
        },
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 6,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })

      await fleet.startJob({ action: "clean", targets: targetsIn(root, ["b"]) })
      await waitFor(
        () => fb.maintainOrder.includes("b") && fleet.getMaintenanceSnapshot().items.some((i) => i.deferrals === 1),
      )

      await fleet.startJob({
        action: "clean",
        targets: targetsIn(root, ["p0", "p1", "p2", "p3"]),
        priorityPaths: ["p0", "p1", "p2", "p3"],
      })
      await waitFor(() => hold.size === 4, "4 priority items active")

      const job4 = await fleet.startJob({ action: "clean", targets: targetsIn(root, ["p4"]), priorityPaths: ["p4"] })
      expect(job4.totalFolders).toBe(1)
      expect(fb.maintainOrder).toEqual(["b", "p0", "p1", "p2", "p3", "p4"])
      for (const g of hold.values()) g.resolve(okMaint())
    },
    TIMEOUT,
  )

  test(
    "background age promotion after 120s beats priority even with consecutivePriority 0 and respects exact threshold",
    async () => {
      const root = await makeRoot(["hold", "bgOld", "p", "bA", "pA"])
      const clock = makeClock(10_000_000)
      const timers = makeTimers(clock)

      const gateA = newGate<ScanRes>()
      const a = makeBridge({
        scan: (target) =>
          target.relPath === "hold" ? gateA.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const fleetA = makeCoordinator({
        root,
        bridge: a.bridge,
        scanConcurrency: 1,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })
      await fleetA.startJob({ action: "index", targets: targetsIn(root, ["hold", "bgOld"]) })
      expect(a.scanOrder).toEqual(["hold"])
      clock.advance(BACKGROUND_AGE_PROMOTE_MS + 1)
      await fleetA.startJob({ action: "index", targets: targetsIn(root, ["p"]), priorityPaths: ["p"] })
      expect(a.scanOrder).toEqual(["hold"])
      gateA.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => a.scanOrder.length >= 2, "aged background to start")
      expect(a.scanOrder[1]).toBe("bgOld")
      await waitFor(() => a.scanOrder.length === 3, "priority to follow aged background")
      expect(a.scanOrder[2]).toBe("p")
      await fleetA.dispose()

      const clockB = makeClock(50_000_000)
      const gateB = newGate<ScanRes>()
      const b = makeBridge({
        scan: (target) =>
          target.relPath === "hold" ? gateB.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const fleetB = makeCoordinator({ root, bridge: b.bridge, scanConcurrency: 1, now: clockB.now })
      await fleetB.startJob({ action: "index", targets: targetsIn(root, ["hold", "bA"]) })
      clockB.advance(BACKGROUND_AGE_PROMOTE_MS - 1)
      await fleetB.startJob({ action: "index", targets: targetsIn(root, ["pA"]), priorityPaths: ["pA"] })
      gateB.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => b.scanOrder.length >= 2, "priority to win below age threshold")
      expect(b.scanOrder[1]).toBe("pA")
      await fleetB.dispose()
    },
    TIMEOUT,
  )

  test(
    "promotion orders moved items by priorityPaths rank and priorityPaths merge is ordered union new-first",
    async () => {
      const root = await makeRoot(["blocker", "x", "y", "z"])
      const gate = newGate<ScanRes>()
      const fb = makeBridge({
        scan: (target) =>
          target.relPath === "blocker" ? gate.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge, scanConcurrency: 1 })
      const main = await fleet.startJob({ action: "index", targets: targetsIn(root, ["blocker", "x", "y", "z"]) })
      expect(main.queuedBackground).toBe(3)

      const p1 = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["blocker", "x", "y", "z"]),
        priorityPaths: ["z", "y"],
      })
      expect(p1.deduped).toBe(true)
      expect(p1.priorityPaths).toEqual(["z", "y"])
      expect(p1.queuedPriority).toBe(2)
      expect(p1.queuedBackground).toBe(1)

      const p2 = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["blocker", "x", "y", "z"]),
        priorityPaths: ["x", "z"],
      })
      expect(p2.priorityPaths).toEqual(["x", "z", "y"])
      expect(p2.queuedPriority).toBe(3)
      checkJobInvariant(p2)

      gate.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => fb.scanOrder.length === 4, "all four items scanned")
      expect(fb.scanOrder).toEqual(["blocker", "x", "z", "y"])
    },
    TIMEOUT,
  )

  test(
    "enqueuedAt preserved on promotion and deferral; deferral demotes lane to background tail",
    async () => {
      const root = await makeRoot(["h", "b1", "x", "bYoung", "pNew"])
      const clock = makeClock(1_000_000)
      const timers = makeTimers(clock)
      const t0 = clock.now()

      const gates = {
        h: newGate<MaintRes>(),
        b1First: newGate<MaintRes>(),
        x: newGate<MaintRes>(),
      }
      let b1Attempts = 0
      const fb = makeBridge({
        maintain: (target) => {
          if (target.relPath === "h") return gates.h.promise
          if (target.relPath === "b1") {
            b1Attempts += 1
            if (b1Attempts === 1) return gates.b1First.promise
            return Promise.resolve(okMaint(50, 2, 3))
          }
          if (target.relPath === "x") return gates.x.promise
          return Promise.resolve(okMaint(0, 0, 0))
        },
      })

      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 1,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })

      const mainT = targetsIn(root, ["b1", "x"])
      await fleet.startJob({ action: "clean", targets: targetsIn(root, ["h"]) })
      const mainJob = await fleet.startJob({ action: "clean", targets: mainT })
      expect(mainJob.queuedPriority).toBe(0)
      expect(mainJob.queuedBackground).toBe(2)
      expect(fb.maintainOrder).toEqual(["h"])

      clock.advance(50_000)
      const dedup = await fleet.startJob({ action: "clean", targets: mainT, priorityPaths: ["b1"] })
      expect(dedup.deduped).toBe(true)
      expect(dedup.id).toBe(mainJob.id)
      expect(dedup.priorityPaths).toEqual(["b1"])
      expect(dedup.queuedPriority).toBe(1)
      expect(dedup.queuedBackground).toBe(1)
      checkJobInvariant(dedup)

      clock.advance(10_000)
      await fleet.startJob({ action: "clean", targets: targetsIn(root, ["bYoung"]) })

      gates.h.resolve(okMaint(0))
      await waitFor(() => fb.maintainOrder[1] === "b1" && b1Attempts === 1, "promoted b1 to run first")
      expect(fb.maintainOrder).toEqual(["h", "b1"])

      clock.advance(30_000)
      gates.b1First.resolve({ skipped: "scan_in_progress", ...okMaint(12_345, 99, 99) })
      await waitFor(() => fb.maintainOrder.at(-1) === "x", "x to run while b1 deferred")

      const during = findJob(fleet, mainJob.id)
      expect(during.queuedPriority).toBe(0)
      expect(during.queuedBackground).toBe(1)
      expect(during.activeFolderCount).toBe(1)
      expect(during.reclaimedBytes).toBe(0)
      expect(during.state).toBe("running")

      const mSnap = checkMaintenance(fleet)
      const deferredItem = mSnap.items.find((i) => i.unitDir === mainT.at(0)?.unitDir)
      expect(deferredItem?.state).toBe("queued")
      expect(deferredItem?.deferrals).toBe(1)
      expect(deferredItem?.kind).toBe("clean")

      timers.advance(MAINT_DEFER_DELAY_MS + 3_000)
      expect(fb.maintainOrder).toEqual(["h", "b1", "x"])

      await fleet.startJob({ action: "clean", targets: targetsIn(root, ["pNew"]), priorityPaths: ["pNew"] })

      const target = t0 + BACKGROUND_AGE_PROMOTE_MS + 1
      timers.advance(target - clock.now())
      expect(clock.now()).toBe(target)
      gates.x.resolve(okMaint(11, 1, 1))

      await waitFor(() => fb.maintainOrder.length >= 4, "b1 to age-promote ahead of fresh priority pNew")
      expect(fb.maintainOrder.slice(0, 4)).toEqual(["h", "b1", "x", "b1"])

      await waitFor(() => findJob(fleet, mainJob.id).state === "completed", "main job completed")
      const done = findJob(fleet, mainJob.id)
      expect(done.completedFolders).toBe(2)
      expect(done.reclaimedBytes).toBe(61)
      expect(done.failed).toBe(0)
    },
    TIMEOUT,
  )
})

describe("indexing-fleet budgets, same-folder exclusion, and invariants", () => {
  test(
    "default budgets max 1 scan and 1 maintenance; overlap on different folders; skip busy-folder head-of-line",
    async () => {
      const root = await makeRoot(["s1", "s2", "m1"])
      const scanGates = new Map<string, Gate<ScanRes>>()
      const maintGates = new Map<string, Gate<MaintRes>>()
      const box: { fleet?: Fleet } = {}
      const fb = makeBridge(
        {
          scan: (target) => {
            const g = newGate<ScanRes>()
            scanGates.set(target.relPath, g)
            return g.promise
          },
          maintain: (target) => {
            const g = newGate<MaintRes>()
            maintGates.set(target.relPath, g)
            return g.promise
          },
        },
        () => {
          const f = box.fleet
          if (!f) return
          for (const j of f.listJobs()) checkJobInvariant(j)
          checkMaintenance(f)
        },
      )
      const f = makeCoordinator({ root, bridge: fb.bridge })
      box.fleet = f

      const scanJob = await f.startJob({ action: "index", targets: targetsIn(root, ["s1", "s2"]) })
      expect(fb.stats.scans).toBe(1)
      expect(fb.scanOrder).toEqual(["s1"])

      const maintJob = await f.startJob({
        action: "compact",
        targets: targetsIn(root, ["s1", "m1"]),
        priorityPaths: ["s1"],
      })
      expect(fb.maintainOrder).toEqual(["m1"])
      expect(fb.stats.scans).toBe(1)
      expect(fb.stats.maint).toBe(1)
      expect(fb.stats.peakScans).toBe(1)
      expect(fb.stats.peakMaint).toBe(1)
      expect(fb.stats.overlap).toBe(0)
      expect(maintGates.has("s1")).toBe(false)

      const mSnap = checkMaintenance(f)
      expect(mSnap.queued).toBe(1)
      expect(mSnap.running).toBe(1)
      expect(mSnap.items.map((i) => i.state)).toEqual(["running", "queued"])
      expect(mSnap.items[0]?.unitDir).toBe(path.resolve(root, "m1"))

      const drainGates = () => {
        for (const g of scanGates.values()) g.resolve({ state: "Complete", message: "ok" })
        for (const g of maintGates.values()) g.resolve(okMaint(5, 1, 1))
      }
      drainGates()
      await waitFor(() => {
        drainGates()
        return findJob(f, scanJob.id).state === "completed" && findJob(f, maintJob.id).state === "completed"
      }, "both jobs complete")
      expect(fb.scanOrder).toEqual(["s1", "s2"])
      expect(fb.maintainOrder).toEqual(["m1", "s1"])
      expect(fb.stats.peakScans).toBe(1)
      expect(fb.stats.peakMaint).toBe(1)
      expect(fb.stats.overlap).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "scanConcurrency 2 allows 2 concurrent scans, blocks same-folder scan until maint ends and maint-vs-maint on same dir",
    async () => {
      const root = await makeRoot(["dA", "dB", "dC"])
      const events: string[] = []
      const maintGateA = newGate<MaintRes>()
      const scanGateB = newGate<ScanRes>()
      const scanGateC = newGate<ScanRes>()
      const scanGateA = newGate<ScanRes>()
      let maintOnACalls = 0

      const fb = makeBridge({
        scan: (target) => {
          events.push(`scan:start:${target.relPath}`)
          if (target.relPath === "dA") return scanGateA.promise
          if (target.relPath === "dB") return scanGateB.promise
          return scanGateC.promise
        },
        maintain: (target) => {
          events.push(`maint:start:${target.relPath}`)
          if (target.relPath === "dA") {
            maintOnACalls += 1
            if (maintOnACalls === 1) {
              return maintGateA.promise.then((r) => {
                events.push(`maint:end:${target.relPath}`)
                return r
              })
            }
          }
          events.push(`maint:end:${target.relPath}`)
          return Promise.resolve(okMaint())
        },
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge, scanConcurrency: 2, maintenanceConcurrency: 2 })
      await fleet.startJob({ action: "compact", targets: targetsIn(root, ["dA"]) })
      expect(fb.maintainOrder).toEqual(["dA"])

      await fleet.startJob({ action: "prune", targets: targetsIn(root, ["dA"]) })
      expect(fb.maintainCalls.filter((c) => c.target.relPath === "dA").length).toBe(1)

      await fleet.startJob({ action: "index", targets: targetsIn(root, ["dA", "dB", "dC"]), priorityPaths: ["dA"] })
      expect(fb.scanOrder).toEqual(["dB", "dC"])
      expect(fb.stats.peakScans).toBe(2)
      expect(fb.stats.maint).toBe(1)
      expect(fb.stats.scans).toBe(2)
      expect(fb.stats.overlap).toBe(0)

      maintGateA.resolve(okMaint(20, 2, 4))
      scanGateB.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => events.includes("scan:start:dA"), "dA scan to start after dA maintenance ended")
      expect(events.lastIndexOf("maint:end:dA")).toBeLessThan(events.indexOf("scan:start:dA"))
      expect(fb.scanOrder).toEqual(["dB", "dC", "dA"])
      expect(fb.stats.overlap).toBe(0)
      expect(fb.stats.peakScans).toBe(2)

      scanGateB.resolve({ state: "Complete", message: "ok" })
      scanGateC.resolve({ state: "Complete", message: "ok" })
      scanGateA.resolve({ state: "Complete", message: "ok" })
      await waitFor(
        () => fleet.listJobs().filter((j) => j.state === "completed").length === 3,
        "all three jobs completed",
      )
      expect(fb.stats.overlap).toBe(0)
      expect(fb.maintainCalls.filter((c) => c.target.relPath === "dA").length).toBe(2)
    },
    TIMEOUT,
  )

  test(
    "job invariant holds across every transition and root fallback runs strictly last after all folders settle",
    async () => {
      const root = await makeRoot(["a", "b", "c"])
      const gates = new Map<string, Gate<ScanRes>>()
      const samples: FleetJobSnapshot[] = []
      const box: { fleet?: Fleet } = {}
      const sampleAll = () => {
        const f = box.fleet
        if (!f) return
        for (const j of f.listJobs()) {
          checkJobInvariant(j)
          samples.push(j)
        }
        checkMaintenance(f)
      }

      const fb = makeBridge(
        {
          scan: async (target, opts) => {
            const g = newGate<ScanRes>()
            gates.set(target.relPath, g)
            if (target.relPath === "a") opts.onProgress?.({ processedFiles: 2, totalFiles: 10, phase: "scan" })
            if (target.relPath === "") opts.onProgress?.({ processedFiles: 1, totalFiles: 4 })
            return g.promise
          },
        },
        sampleAll,
      )
      const fleet = makeCoordinator({ root, bridge: fb.bridge, scanConcurrency: 2 })
      box.fleet = fleet
      sampleAll()

      const job = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["a", "b", "c"]),
        priorityPaths: ["b"],
        includeRootFallback: true,
      })
      expect(job.includeRootFallback).toBe(true)
      expect(job.totalFolders).toBe(3)
      expect(job.rootFallbackState).toBe("queued")
      expect(job.activeFolderCount).toBe(2)
      expect(fb.scanOrder.includes("")).toBe(false)
      const aActive = findJob(fleet, job.id).active.find((a) => a.relPath === "a")
      expect(aActive).toEqual({ relPath: "a", phase: "scan", processedFiles: 2, totalFiles: 10 })

      gates.get("b")?.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(fleet, job.id).completedFolders === 1, "b finished")
      gates.get("a")?.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(fleet, job.id).completedFolders === 2, "a finished")

      const mid = findJob(fleet, job.id)
      expect(mid.completedFolders).toBe(2)
      expect(mid.activeFolderCount).toBe(1)
      expect(mid.activeFolderCount).toBeLessThan(2)
      expect(mid.queuedPriority).toBe(0)
      expect(mid.queuedBackground).toBe(0)
      expect(mid.rootFallbackState).toBe("queued")
      expect(mid.state).toBe("running")
      expect(fb.scanOrder.includes("")).toBe(false)

      gates.get("c")?.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(fleet, job.id).rootFallbackState === "running", "root fallback running")

      const rootRunning = findJob(fleet, job.id)
      expect(rootRunning.state).toBe("running")
      expect(rootRunning.completedFolders).toBe(3)
      expect(rootRunning.totalFolders).toBe(3)
      expect(rootRunning.activeFolderCount).toBe(0)
      expect(rootRunning.currentFolder).toBeUndefined()
      expect(rootRunning.active.length).toBe(1)
      expect(rootRunning.active[0]).toEqual({ relPath: "", phase: "scan", processedFiles: 1, totalFiles: 4 })
      expect(fb.scanOrder.at(-1)).toBe("")
      expect(fb.scanOrder.filter((r) => r === "").length).toBe(1)

      gates.get("")?.resolve({ state: "Complete", message: "root ok" })
      await waitFor(() => findJob(fleet, job.id).state === "completed", "job completed after root")
      const done = findJob(fleet, job.id)
      expect(done.rootFallbackState).toBe("completed")
      expect(done.completedAt).toBeDefined()
      expect(done.active).toEqual([])
      expect(samples.length).toBeGreaterThanOrEqual(8)
    },
    TIMEOUT,
  )

  test(
    "root fallback error sets rootFallbackState error and completed_with_errors; root-only and explicit root targets",
    async () => {
      const root = await makeRoot(["a"])
      const fb = makeBridge({
        scan: (target) =>
          Promise.resolve(
            target.relPath === "" ? { state: "Error", message: "root failure" } : { state: "Complete", message: "ok" },
          ),
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge })

      const rootT = buildFleetTarget({
        workspaceRoot: root,
        relPath: "",
        profile,
        lancedbDir: path.join(root, ".lance"),
        cacheDirectory: path.join(root, ".cache"),
      })

      const j1 = await fleet.startJob({
        action: "index",
        targets: [...targetsIn(root, ["a"]), rootT, { ...rootT }],
      })
      expect(j1.includeRootFallback).toBe(true)
      expect(j1.totalFolders).toBe(1)
      await waitFor(() => findJob(fleet, j1.id).state === "completed_with_errors")
      const s1 = findJob(fleet, j1.id)
      expect(s1.rootFallbackState).toBe("error")
      expect(s1.failed).toBe(0)
      expect(s1.errors).toEqual([{ relPath: "", message: "root failure" }])
      expect(s1.totalFolders).toBe(1)
      expect(fb.scanOrder.filter((r) => r === "").length).toBe(1)

      const fb2 = makeBridge()
      const fleet2 = makeCoordinator({ root, bridge: fb2.bridge })
      const j2 = await fleet2.startJob({ action: "rescan", targets: [], includeRootFallback: true })
      expect(j2.totalFolders).toBe(0)
      await waitFor(() => findJob(fleet2, j2.id).state === "completed")
      const s2 = findJob(fleet2, j2.id)
      expect(s2.rootFallbackState).toBe("completed")
      expect(s2.totalFolders).toBe(0)
      expect(s2.completedFolders).toBe(0)
      expect(fb2.scanOrder).toEqual([""])

      const j3 = await fleet2.startJob({ action: "index", targets: [] })
      expect(j3.state).toBe("completed")
      expect(j3.totalFolders).toBe(0)
      expect(j3.includeRootFallback).toBe(false)
    },
    TIMEOUT,
  )

  test(
    "active maintain phases start prune/compact and follow onPhase; scan passes action rescan",
    async () => {
      const root = await makeRoot(["a", "b"])
      const gate = newGate<MaintRes>()
      let seenOpts: MaintOpts | undefined
      const fb = makeBridge({
        maintain: (_target, opts) => {
          seenOpts = opts
          return gate.promise
        },
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge })
      const job = await fleet.startJob({ action: "clean", targets: targetsIn(root, ["a"]) })
      expect(findJob(fleet, job.id).active[0]).toEqual({ relPath: "a", phase: "prune" })
      expect(seenOpts?.kind).toBe("clean")
      seenOpts?.onPhase?.("compact")
      expect(findJob(fleet, job.id).active[0]?.phase).toBe("compact")
      gate.resolve(okMaint())
      await waitFor(() => findJob(fleet, job.id).state === "completed")

      const gateB = newGate<MaintRes>()
      let bOpts: MaintOpts | undefined
      const fbB = makeBridge({
        maintain: (_target, opts) => {
          bOpts = opts
          return gateB.promise
        },
      })
      const fleetB = makeCoordinator({ root, bridge: fbB.bridge })
      const jobB = await fleetB.startJob({ action: "compact", targets: targetsIn(root, ["b"]) })
      expect(findJob(fleetB, jobB.id).active[0]).toEqual({ relPath: "b", phase: "compact" })
      bOpts?.onPhase?.("prune")
      expect(findJob(fleetB, jobB.id).active[0]?.phase).toBe("prune")
      gateB.resolve(okMaint())
      await waitFor(() => findJob(fleetB, jobB.id).state === "completed")

      const fb3 = makeBridge()
      const fleet3 = makeCoordinator({ root, bridge: fb3.bridge })
      await fleet3.startJob({ action: "rescan", targets: targetsIn(root, ["a"]) })
      expect(fb3.scanCalls[0]?.opts.action).toBe("rescan")
    },
    TIMEOUT,
  )
})

describe("indexing-fleet maintenance outcomes and deferral timers", () => {
  test(
    "scan_in_progress then cancelled requeues from background with deferrals 1, 2 and 2s notBefore, metrics once on final ok",
    async () => {
      const root = await makeRoot(["a"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      let attempts = 0
      const fb = makeBridge({
        maintain: () => {
          attempts += 1
          if (attempts === 1) return Promise.resolve({ skipped: "scan_in_progress", ...okMaint(999, 9, 9) })
          if (attempts === 2) return Promise.resolve({ skipped: "cancelled", ...okMaint(888, 8, 8) })
          return Promise.resolve(okMaint(500, 2, 7))
        },
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 1,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })

      const job = await fleet.startJob({ action: "compact", targets: targetsIn(root, ["a"]) })
      await waitFor(() => attempts === 1 && fleet.getMaintenanceSnapshot().items[0]?.deferrals === 1, "first deferral")

      expect(timers.list().length).toBe(1)
      expect(timers.list()[0]?.ms).toBe(MAINT_DEFER_DELAY_MS)
      expect(timers.list()[0]?.unrefed).toBe(true)
      expect(attempts).toBe(1)
      const mid1 = findJob(fleet, job.id)
      expect(mid1.state).toBe("running")
      expect(mid1.queuedBackground).toBe(1)
      expect(mid1.queuedPriority).toBe(0)
      expect(mid1.completedFolders).toBe(0)
      expect(mid1.reclaimedBytes).toBe(0)

      timers.advance(MAINT_DEFER_DELAY_MS - 1)
      expect(attempts).toBe(1) // respects notBefore — no early retry
      timers.advance(1)
      expect(attempts).toBe(2)
      await waitFor(() => fleet.getMaintenanceSnapshot().items[0]?.deferrals === 2, "second deferral")
      expect(timers.list().length).toBe(1)
      expect(timers.list()[0]?.ms).toBe(MAINT_DEFER_DELAY_MS)
      expect(findJob(fleet, job.id).reclaimedBytes).toBe(0)

      timers.advance(MAINT_DEFER_DELAY_MS)
      expect(attempts).toBe(3)
      await waitFor(() => findJob(fleet, job.id).state === "completed", "job completed after retry")
      const done = findJob(fleet, job.id)
      expect(done.reclaimedBytes).toBe(500)
      expect(done.removedFiles).toBe(2)
      expect(done.removedChunks).toBe(7)
      expect(done.completedFolders).toBe(1)
      expect(done.failed).toBe(0)
      expect(done.errors).toEqual([])
      expect(checkMaintenance(fleet).items).toEqual([])
      expect(timers.list().length).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "MAINT_DEFERRAL_CAP 2 settles benign skip on 3rd consecutive scan_in_progress without error and never retries again",
    async () => {
      const root = await makeRoot(["a"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      const fb = makeBridge({
        maintain: () => Promise.resolve({ skipped: "scan_in_progress", ...okMaint(100, 1, 1) }),
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 1,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })

      const job = await fleet.startJob({ action: "prune", targets: targetsIn(root, ["a"]) })
      await waitFor(() => fleet.getMaintenanceSnapshot().items[0]?.deferrals === 1, "deferral 1")
      expect(MAINT_DEFERRAL_CAP).toBe(2)
      timers.advance(MAINT_DEFER_DELAY_MS)
      await waitFor(() => fleet.getMaintenanceSnapshot().items[0]?.deferrals === 2, "deferral 2")
      expect(fb.maintainCalls.length).toBe(2)

      timers.advance(MAINT_DEFER_DELAY_MS)
      await waitFor(() => findJob(fleet, job.id).state === "completed", "job completed after cap")
      expect(fb.maintainCalls.length).toBe(3)
      const done = findJob(fleet, job.id)
      expect(done.failed).toBe(0)
      expect(done.errors).toEqual([])
      expect(done.reclaimedBytes).toBe(0)
      expect(done.completedFolders).toBe(1)
      expect(done.totalFolders).toBe(1)
      expect(timers.list().length).toBe(0)

      timers.advance(30_000)
      expect(fb.maintainCalls.length).toBe(3)
    },
    TIMEOUT,
  )

  test(
    "notBefore head-of-line item skipped so other folder maintenance runs and MaintenanceQueueSnapshot lists running first",
    async () => {
      const root = await makeRoot(["a", "b"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      const gateB = newGate<MaintRes>()
      let aAttempts = 0
      const fb = makeBridge({
        maintain: (target) => {
          if (target.relPath === "a") {
            aAttempts += 1
            if (aAttempts === 1) return Promise.resolve({ skipped: "scan_in_progress", ...okMaint() })
            return Promise.resolve(okMaint(42, 1, 1))
          }
          return gateB.promise
        },
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 1,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })

      const jobA = await fleet.startJob({ action: "prune", targets: targetsIn(root, ["a"]) })
      await waitFor(() => aAttempts === 1 && fleet.getMaintenanceSnapshot().items[0]?.deferrals === 1)
      const jobB = await fleet.startJob({ action: "prune", targets: targetsIn(root, ["b"]) })

      await waitFor(() => fb.maintainOrder.includes("b"), "b ran despite a queued ahead on notBefore")
      expect(aAttempts).toBe(1)

      const snap = checkMaintenance(fleet)
      expect(snap.running).toBe(1)
      expect(snap.queued).toBe(1)
      expect(snap.items.map((i) => i.state)).toEqual(["running", "queued"])
      expect(snap.items[0]?.unitDir).toBe(path.resolve(root, "b"))
      expect(snap.items[1]?.unitDir).toBe(path.resolve(root, "a"))
      expect(snap.items[1]?.deferrals).toBe(1)
      expect(snap.items[1]?.kind).toBe("prune")
      expect(snap.current).toBe(snap.items[0]?.dbPath)
      expect(fleet.activeMaintenanceCount()).toBe(2)

      gateB.resolve(okMaint(7, 1, 1))
      await waitFor(() => findJob(fleet, jobB.id).state === "completed")
      expect(aAttempts).toBe(1) // a still waiting on its own notBefore

      timers.advance(MAINT_DEFER_DELAY_MS)
      await waitFor(() => findJob(fleet, jobA.id).state === "completed")
      expect(aAttempts).toBe(2)
      expect(findJob(fleet, jobA.id).reclaimedBytes).toBe(42)
      const empty = checkMaintenance(fleet)
      expect(empty.items).toEqual([])
      expect("current" in empty).toBe(false)
    },
    TIMEOUT,
  )

  test(
    "not_indexed settles cleanly with zero metrics; errors capped at 20 while failed counts all failures and messages sanitized",
    async () => {
      const root = await makeRoot(["a", "b"])
      const fb = makeBridge({
        maintain: (target) =>
          Promise.resolve(
            target.relPath === "a" ? { skipped: "not_indexed", ...okMaint(50, 5, 5) } : okMaint(25, 2, 3),
          ),
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge })
      const j1 = await fleet.startJob({ action: "prune", targets: targetsIn(root, ["a", "b"]) })
      await waitFor(() => findJob(fleet, j1.id).state === "completed")
      const s1 = findJob(fleet, j1.id)
      expect(s1.state).toBe("completed")
      expect(s1.failed).toBe(0)
      expect(s1.errors).toEqual([])
      expect(s1.reclaimedBytes).toBe(25)
      expect(s1.removedFiles).toBe(2)
      expect(s1.removedChunks).toBe(3)

      const names = Array.from({ length: 26 }, (_, i) => `f${i}`)
      const fb2 = makeBridge({
        scan: (target) => {
          if (target.relPath === "f25") return Promise.reject(new Error("bridge\tthrew\u0000 badly\n"))
          return Promise.resolve({ state: "Error", message: `fail\u0000 ${target.relPath}\n\t` + "x".repeat(400) })
        },
      })
      const fleet2 = makeCoordinator({ root, bridge: fb2.bridge, scanConcurrency: 5 })
      const j2 = await fleet2.startJob({ action: "index", targets: targetsIn(root, names) })
      await waitFor(() => findJob(fleet2, j2.id).state === "completed_with_errors")
      const s2 = findJob(fleet2, j2.id)
      expect(s2.state).toBe("completed_with_errors")
      expect(s2.failed).toBe(26)
      expect(s2.errors.length).toBe(20)
      expect(s2.completedFolders).toBe(26)
      for (const e of s2.errors) {
        expect(e.message.length).toBeLessThanOrEqual(300)
        expect(e.message.includes("  ")).toBe(false)
      }
    },
    TIMEOUT,
  )
})

describe("indexing-fleet dedupe, retention, cancel, pause, and deep copies", () => {
  test(
    "manual job dedupe matches action/target set/root flag; auto index dedupe promotes priorityPaths without second job",
    async () => {
      const root = await makeRoot(["a", "b", "c"])
      const gateA = newGate<ScanRes>()
      const fb = makeBridge({
        scan: (target) =>
          target.relPath === "a" ? gateA.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge, scanConcurrency: 1 })
      const j1 = await fleet.startJob({ action: "index", targets: targetsIn(root, ["a", "b"]) })

      const manualDedup = await fleet.startJob({ action: "index", targets: targetsIn(root, ["b", "a"]) })
      expect(manualDedup.deduped).toBe(true)
      expect(manualDedup.id).toBe(j1.id)
      expect(manualDedup.totalFolders).toBe(2)
      const runningList = fleet.listJobs().filter((j) => j.state === "running")
      expect(runningList.length).toBe(1)
      const onlyRunning = runningList.at(0)
      expect(onlyRunning && "deduped" in onlyRunning).toBe(false)

      // Same action/targets but different includeRootFallback flag must NOT dedupe.
      const diffRoot = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["a", "b"]),
        includeRootFallback: true,
      })
      expect(diffRoot.deduped).toBeUndefined()
      expect(diffRoot.id).not.toBe(j1.id)
      fleet.cancelJob(diffRoot.id)

      // Different targets must NOT dedupe.
      const diffTargets = await fleet.startJob({ action: "index", targets: targetsIn(root, ["c"]) })
      expect(diffTargets.deduped).toBeUndefined()
      expect(diffTargets.id).not.toBe(j1.id)
      fleet.cancelJob(diffTargets.id)

      // Auto index job with an uncovered target creates a new auto job for only that target.
      const beforeCount = fleet.listJobs().filter((j) => j.state === "running").length
      const autoNew = await fleet.startJob({
        action: "index",
        trigger: "auto",
        targets: targetsIn(root, ["c"]),
        priorityPaths: ["b"],
      })
      expect(autoNew.deduped).toBeUndefined()
      expect(autoNew.id).not.toBe(j1.id)
      expect(autoNew.trigger).toBe("auto")
      expect(autoNew.totalFolders).toBe(1)
      expect(fleet.listJobs().filter((j) => j.state === "running").length).toBe(beforeCount + 1)
      expect(findJob(fleet, j1.id).priorityPaths).toEqual([])

      // Auto index job with the same covered target set dedupes and promotes priorityPaths on the existing job.
      const autoDedup = await fleet.startJob({
        action: "index",
        trigger: "auto",
        targets: targetsIn(root, ["b", "a"]),
        priorityPaths: ["b"],
      })
      expect(autoDedup.deduped).toBe(true)
      expect(autoDedup.id).toBe(j1.id)
      expect(fleet.listJobs().filter((j) => j.state === "running").length).toBe(beforeCount + 1)
      const promoted = findJob(fleet, j1.id)
      expect(promoted.priorityPaths).toContain("b")
      expect(promoted.queuedPriority).toBe(1)
      expect(promoted.queuedBackground).toBe(0)

      // Auto index job whose targets are all already covered by another running job dedupes without
      // creating a job or mutating the existing job's priority ordering.
      const coveredSubset = await fleet.startJob({
        action: "index",
        trigger: "auto",
        targets: targetsIn(root, ["a"]),
        priorityPaths: ["a"],
      })
      expect(coveredSubset.deduped).toBe(true)
      expect(fleet.listJobs().filter((j) => j.state === "running").length).toBe(beforeCount + 1)
      expect(findJob(fleet, j1.id).priorityPaths).toEqual(["b"])

      gateA.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(fleet, j1.id).state === "completed")
      await waitFor(() => findJob(fleet, autoNew.id).state === "completed")
      expect(fb.scanOrder).toEqual(["a", "b", "c"]) // uncovered c scanned once; covered targets never duplicated
    },
    TIMEOUT,
  )

  test(
    "listJobs returns <=10 finished and <=16 running, prunes >30min finished jobs, never drops running from internal map",
    async () => {
      const root = await makeRoot()
      const clock = makeClock()
      const fb = makeBridge()
      const fleet = makeCoordinator({ root, bridge: fb.bridge, now: clock.now })

      const doneIds: string[] = []
      for (let i = 0; i < 14; i++) {
        const j = await fleet.startJob({ action: "index", targets: targetsIn(root, [`seq${i}`]) })
        doneIds.push(j.id)
        await waitFor(() => fleet.listJobs().some((x) => x.id === j.id && x.state === "completed"), `job ${i} done`)
        clock.advance(1)
      }
      const listed = fleet.listJobs()
      expect(listed.length).toBe(10)
      expect(listed.every((j) => j.state === "completed")).toBe(true)
      expect(listed.map((j) => j.id)).not.toContain(doneIds[0])
      expect(listed[0]?.id).toBe(doneIds[13])
      for (let i = 0; i < listed.length - 1; i++) {
        expect(listed[i]?.completedAt ?? 0).toBeGreaterThanOrEqual(listed[i + 1]?.completedAt ?? 0)
      }

      // 20 jobs that all stay running (1 active gate-held item each across separate target sets).
      const holdGate = newGate<ScanRes>()
      const holdFb = makeBridge({ scan: () => holdGate.promise })
      const fleet2 = makeCoordinator({ root, bridge: holdFb.bridge, scanConcurrency: 1 })
      const runIds: string[] = []
      for (let i = 0; i < 20; i++) {
        const j = await fleet2.startJob({
          action: "index",
          targets: targetsIn(root, [`r${i}a`, `r${i}b`]),
        })
        runIds.push(j.id)
      }
      expect(runIds.length).toBe(20)
      const runningListed = fleet2.listJobs()
      expect(runningListed.length).toBe(16)
      expect(runningListed.every((j) => j.state === "running")).toBe(true)
      const cancelAll = fleet2.cancelJob()
      expect(cancelAll.ok).toBe(true)
      expect(cancelAll.cancelled).toBe(20)
      expect(fleet2.listJobs().every((j) => j.state !== "running")).toBe(true)
      expect(fleet2.listJobs().length).toBeLessThanOrEqual(10)
      holdGate.resolve({ state: "Complete", message: "ok" })

      // Advance past 30 minutes: old finished jobs pruned from internal map and listJobs.
      clock.advance(31 * 60_000)
      expect(fleet.listJobs()).toEqual([])
    },
    TIMEOUT,
  )

  test(
    "snapshots from startJob, listJobs and dedupe are deep-copied and isolated from internal state",
    async () => {
      const root = await makeRoot(["bad", "a"])
      const gate = newGate<ScanRes>()
      const fb = makeBridge({
        scan: (target) => {
          if (target.relPath === "bad") return Promise.resolve({ state: "Error", message: "bad things" })
          return gate.promise
        },
      })
      const fleet = makeCoordinator({ root, bridge: fb.bridge })
      const j = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["bad", "a"]),
        priorityPaths: ["bad"],
        includeRootFallback: true,
      })
      await waitFor(() => findJob(fleet, j.id).errors.length === 1)

      j.errors.push({ relPath: "mut", message: "mut" })
      if (j.errors[0]) j.errors[0].message = "hacked"
      j.priorityPaths.push("hacked")
      j.profile.modelId = "hacked-model"
      j.state = "cancelled"
      if (j.active[0]) j.active[0].relPath = "hacked-rel"

      const fresh1 = findJob(fleet, j.id)
      expect(fresh1.errors).toEqual([{ relPath: "bad", message: "bad things" }])
      expect(fresh1.priorityPaths).toEqual(["bad"])
      expect(fresh1.profile.modelId).toBe(profile.modelId)
      expect(fresh1.state).toBe("running")

      const listCopy = fleet.listJobs().find((x) => x.id === j.id)
      if (listCopy) {
        listCopy.errors.length = 0
        listCopy.priorityPaths.length = 0
        listCopy.active.length = 0
        listCopy.rootFallbackState = "completed"
      }
      const fresh2 = findJob(fleet, j.id)
      expect(fresh2.errors.length).toBe(1)
      expect(fresh2.priorityPaths).toEqual(["bad"])
      expect(fresh2.active.length).toBe(1)
      expect(fresh2.rootFallbackState).toBe("queued")

      const dedupCopy = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["bad", "a"]),
        includeRootFallback: true,
      })
      expect(dedupCopy.deduped).toBe(true)
      dedupCopy.priorityPaths.push("dedup-mut")
      expect(findJob(fleet, j.id).priorityPaths).toEqual(["bad"])
      expect("deduped" in findJob(fleet, j.id)).toBe(false)

      gate.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(fleet, j.id).state === "completed_with_errors")
    },
    TIMEOUT,
  )

  test(
    "cancelJob mid-flight settles counts synchronously, aborts signals, ignores late results, scopes by jobId and drops maint items",
    async () => {
      const root = await makeRoot(["a", "b", "c", "d", "e", "x", "y", "m1", "m2", "m3"])
      const clock = makeClock()
      const scanSignals: AbortSignal[] = []
      const maintGates = new Map<string, Gate<MaintRes>>()
      const scanGates: Array<Gate<ScanRes>> = []
      const fb = makeBridge({
        scan: (_target, opts) => {
          scanSignals.push(opts.signal)
          const g = newGate<ScanRes>()
          scanGates.push(g)
          return g.promise
        },
        maintain: (target) => {
          const g = newGate<MaintRes>()
          maintGates.set(target.relPath, g)
          return g.promise
        },
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        scanConcurrency: 2,
        maintenanceConcurrency: 1,
        now: clock.now,
      })

      const job1 = await fleet.startJob({
        action: "index",
        targets: targetsIn(root, ["a", "b", "c", "d", "e"]),
        priorityPaths: ["a", "b", "c"],
      })
      expect(job1.activeFolderCount).toBe(2)
      expect(job1.queuedPriority).toBe(1)
      expect(job1.queuedBackground).toBe(2)
      checkJobInvariant(job1)

      const job2 = await fleet.startJob({ action: "index", targets: targetsIn(root, ["x", "y"]) })
      expect(job2.state).toBe("running")

      const maint1 = await fleet.startJob({ action: "clean", targets: targetsIn(root, ["m1", "m2"]) })
      const maint2 = await fleet.startJob({ action: "clean", targets: targetsIn(root, ["m3"]) })
      expect(checkMaintenance(fleet).items.length).toBe(3)
      expect(fleet.activeMaintenanceCount()).toBe(3)

      clock.advance(123)
      const res = fleet.cancelJob(job1.id)
      expect(res).toEqual({ ok: true, cancelled: 1 })

      const c1 = findJob(fleet, job1.id)
      expect(c1.state).toBe("cancelled")
      expect(c1.completedAt).toBe(clock.now())
      expect(c1.queuedPriority).toBe(0)
      expect(c1.queuedBackground).toBe(0)
      expect(c1.activeFolderCount).toBe(0)
      expect(c1.completedFolders).toBe(c1.totalFolders)
      expect(c1.active).toEqual([])
      expect(scanSignals[0]?.aborted).toBe(true)
      expect(scanSignals[1]?.aborted).toBe(true)
      expect(findJob(fleet, job2.id).state).toBe("running") // other job untouched

      // Cancel one maintenance job -> its items drop immediately, other running maint job items remain.
      expect(fleet.cancelJob(maint1.id).cancelled).toBe(1)
      const afterOneMaint = checkMaintenance(fleet)
      expect(afterOneMaint.items.every((i) => i.unitDir !== targetsIn(root, ["m1"]).at(0)?.unitDir)).toBe(true)
      expect(afterOneMaint.items.every((i) => i.unitDir !== targetsIn(root, ["m2"]).at(0)?.unitDir)).toBe(true)
      expect(fleet.activeMaintenanceCount()).toBe(1)
      expect(maintGates.get("m1")).toBeDefined()

      // Late resolutions / rejections after an event-loop flush must not alter cancelled job counters/state/metrics.
      const job1ScansBeforeLate = fb.scanCalls.filter((c) => c.opts.jobId === job1.id).length
      scanGates[0]?.resolve({ state: "Complete", message: "late ok" })
      scanGates[1]?.reject(new Error("late scan failure"))
      maintGates.get("m1")?.resolve(okMaint(50_000, 500, 500))
      await new Promise<void>((resolve) => setTimeout(resolve, 0))

      const stillCancelled = findJob(fleet, job1.id)
      expect(stillCancelled.state).toBe("cancelled")
      expect(stillCancelled.completedFolders).toBe(stillCancelled.totalFolders)
      expect(stillCancelled.errors).toEqual([])
      expect(stillCancelled.reclaimedBytes).toBe(0)
      expect(findJob(fleet, maint1.id).state).toBe("cancelled")
      expect(findJob(fleet, maint1.id).reclaimedBytes).toBe(0)
      expect(findJob(fleet, maint1.id).completedFolders).toBe(2)
      expect(fb.scanCalls.filter((c) => c.opts.jobId === job1.id).length).toBe(job1ScansBeforeLate)
      expect(findJob(fleet, job2.id).state).toBe("running")
      expect(findJob(fleet, maint2.id).state).toBe("running")

      // cancelJob() without jobId cancels ALL remaining running jobs and clears maintenance snapshot.
      const all = fleet.cancelJob()
      expect(all.ok).toBe(true)
      expect(all.cancelled).toBe(2)
      expect(fleet.listJobs().every((j) => j.state !== "running")).toBe(true)
      expect(checkMaintenance(fleet).items).toEqual([])
      expect(fleet.activeMaintenanceCount()).toBe(0)

      maintGates.get("m3")?.resolve(okMaint(10))
      for (const g of maintGates.values()) g.resolve(okMaint(10))
      for (const g of scanGates) g.resolve({ state: "Complete", message: "ok" })
    },
    TIMEOUT,
  )

  test(
    "pauseTarget settles queued/running folder without hanging job, calls onStopReason, and root pause affects only root",
    async () => {
      const root = await makeRoot(["a", "b", "c", "x", "y"])
      const stopReasons: Array<{ relPath: string; reason: string }> = []
      const onStopReason = (target: FleetTarget, reason: string) => {
        stopReasons.push({ relPath: target.relPath, reason })
      }

      // Subcase 1: pause a while queued; job still completes without scanning a.
      const gateB = newGate<ScanRes>()
      const fb1 = makeBridge({
        scan: (target) =>
          target.relPath === "b" ? gateB.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const f1 = makeCoordinator({ root, bridge: fb1.bridge, scanConcurrency: 1, onStopReason })
      const j1 = await f1.startJob({ action: "index", targets: targetsIn(root, ["b", "a", "c"]) })
      f1.pauseTarget(path.join(root, "a"))
      const mid1 = findJob(f1, j1.id)
      expect(mid1.completedFolders).toBe(1)
      expect(mid1.queuedBackground).toBe(1)
      expect(mid1.activeFolderCount).toBe(1)
      expect(mid1.totalFolders).toBe(3)
      expect(stopReasons).toContainEqual({ relPath: "a", reason: "Paused by user" })

      gateB.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(f1, j1.id).state === "completed")
      expect(fb1.scanOrder.slice().sort()).toEqual(["b", "c"])
      expect(findJob(f1, j1.id).completedFolders).toBe(3)
      expect(findJob(f1, j1.id).failed).toBe(0)

      // Subcase 2: pause a while running -> signal aborted, counted settled immediately, late settle ignored, job completes.
      const gateA = newGate<ScanRes>()
      let aSignal: AbortSignal | undefined
      const fb2 = makeBridge({
        scan: (target, opts) => {
          if (target.relPath !== "a") return Promise.resolve({ state: "Complete", message: "ok" })
          aSignal = opts.signal
          return gateA.promise
        },
      })
      const f2 = makeCoordinator({ root, bridge: fb2.bridge, scanConcurrency: 1, onStopReason })
      const j2 = await f2.startJob({ action: "index", targets: targetsIn(root, ["a", "c"]) })
      f2.pauseTarget(path.join(root, "a"))
      expect(aSignal?.aborted).toBe(true)
      const mid2 = findJob(f2, j2.id)
      expect(mid2.completedFolders).toBe(1)
      expect(mid2.activeFolderCount).toBe(0)
      expect(mid2.state).toBe("running")
      gateA.reject(new Error("aborted by pause"))
      await waitFor(() => findJob(f2, j2.id).state === "completed")
      expect(findJob(f2, j2.id).failed).toBe(0)
      expect(findJob(f2, j2.id).errors).toEqual([])

      // Subcase 3: pause workspaceRoot cancels root fallback only without touching folder items.
      const gateX = newGate<ScanRes>()
      let xSignal: AbortSignal | undefined
      const fb3 = makeBridge({
        scan: (target, opts) => {
          if (target.relPath === "x") {
            xSignal = opts.signal
            return gateX.promise
          }
          return Promise.resolve({ state: "Complete", message: "ok" })
        },
      })
      const f3 = makeCoordinator({ root, bridge: fb3.bridge, scanConcurrency: 1, onStopReason })
      const j3 = await f3.startJob({
        action: "index",
        targets: targetsIn(root, ["x", "y"]),
        includeRootFallback: true,
      })
      expect(findJob(f3, j3.id).rootFallbackState).toBe("queued")
      f3.pauseTarget(root)
      const mid3 = findJob(f3, j3.id)
      expect(mid3.rootFallbackState).toBe("cancelled")
      expect(mid3.includeRootFallback).toBe(true)
      expect(xSignal?.aborted).toBe(false)
      expect(mid3.activeFolderCount).toBe(1)
      expect(mid3.completedFolders).toBe(0)

      gateX.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(f3, j3.id).state === "completed")
      expect(fb3.scanOrder).toEqual(["x", "y"]) // root scan never ran; folders x and y unaffected
      expect(findJob(f3, j3.id).rootFallbackState).toBe("cancelled")
      expect(findJob(f3, j3.id).totalFolders).toBe(2)
      expect(findJob(f3, j3.id).completedFolders).toBe(2)
    },
    TIMEOUT,
  )

  test(
    "pauseJob pauses only selected includePaths, pauses all including root when no paths, and rejects unknown jobId",
    async () => {
      const root = await makeRoot(["a", "b", "c", "d"])
      const stopReasons: Array<{ relPath: string; reason: string }> = []
      const onStopReason = (target: FleetTarget, reason: string) => {
        stopReasons.push({ relPath: target.relPath, reason })
      }

      const gateB = newGate<ScanRes>()
      const fb1 = makeBridge({
        scan: (target) =>
          target.relPath === "b" ? gateB.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const f1 = makeCoordinator({ root, bridge: fb1.bridge, scanConcurrency: 1, onStopReason })
      const j1 = await f1.startJob({ action: "index", targets: targetsIn(root, ["b", "a", "c"]) })
      expect(f1.pauseJob(j1.id, ["a"])).toEqual({ ok: true, paused: 1 })
      const mid = findJob(f1, j1.id)
      expect(mid.state).toBe("running")
      expect(mid.completedFolders).toBe(1)
      expect(stopReasons).toContainEqual({ relPath: "a", reason: "Paused by user" })
      gateB.resolve({ state: "Complete", message: "ok" })
      await waitFor(() => findJob(f1, j1.id).state === "completed")
      expect(f1.listJobs().find((job) => job.id === j1.id)?.state).not.toBe("cancelled")
      expect(fb1.scanOrder.slice().sort()).toEqual(["b", "c"])

      const stopAll: Array<{ relPath: string; reason: string }> = []
      const gateD = newGate<ScanRes>()
      const fb2 = makeBridge({
        scan: (target) =>
          target.relPath === "d" ? gateD.promise : Promise.resolve({ state: "Complete", message: "ok" }),
      })
      const f2 = makeCoordinator({
        root,
        bridge: fb2.bridge,
        scanConcurrency: 1,
        onStopReason: (target, reason) => stopAll.push({ relPath: target.relPath, reason }),
      })
      const j2 = await f2.startJob({
        action: "index",
        targets: targetsIn(root, ["d", "c"]),
        includeRootFallback: true,
      })
      expect(f2.pauseJob()).toEqual({ ok: true, paused: 3 })
      expect(stopAll).toHaveLength(3)
      expect(stopAll.every((entry) => entry.reason === "Paused by user")).toBe(true)
      expect(stopAll.map((entry) => entry.relPath).sort()).toEqual(["", "c", "d"])
      const done2 = findJob(f2, j2.id)
      expect(done2.state).toBe("completed")
      expect(done2.rootFallbackState).toBe("cancelled")
      expect(done2.completedFolders).toBe(2)
      expect(fb2.scanOrder).toEqual(["d"])
      expect(f2.pauseJob("missing-job-id")).toEqual({ ok: false, paused: 0 })
      expect(f1.pauseJob("missing-job-id")).toEqual({ ok: false, paused: 0 })
    },
    TIMEOUT,
  )
})

describe("indexing-fleet auto maintenance and dispose", () => {
  test(
    "runAutoMaintenanceOnce enqueues auto clean only, skips duplicate while running, and auto timers obey initial/interval/dispose",
    async () => {
      const root = await makeRoot(["f1", "f2"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      const gate = newGate<MaintRes>()
      let listedTargets = targetsIn(root, ["f1"])
      let listCalls = 0
      const fb = makeBridge({
        maintain: () => gate.promise,
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 2,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        autoMaintenance: { initialDelayMs: 1000, intervalMs: 5000 },
        listAutoMaintenanceTargets: async () => {
          listCalls += 1
          return listedTargets
        },
      })

      // Initial timer scheduled at initialDelayMs and unref'd.
      expect(timers.list().length).toBe(1)
      expect(timers.list()[0]?.ms).toBe(1000)
      expect(timers.list()[0]?.unrefed).toBe(true)
      expect(listCalls).toBe(0)

      timers.advance(1000)
      expect(timers.list().some((t) => t.ms === 5000)).toBe(true) // next interval scheduled right away
      await waitFor(
        () => fleet.listJobs().some((j) => j.trigger === "auto" && j.action === "clean"),
        "auto clean job running",
      )
      await waitFor(() => fb.maintainCalls.length === 1, "maintain invoked for auto clean")

      const runningAuto = fleet.listJobs().find((j) => j.trigger === "auto")
      expect(runningAuto?.action).toBe("clean")
      expect(runningAuto?.includeRootFallback).toBe(false)
      expect(runningAuto?.rootFallbackState).toBeUndefined()
      expect(fb.scanCalls.length).toBe(0) // auto clean never scans

      // Second auto maintenance while one is running returns null and creates no job.
      const again = await fleet.runAutoMaintenanceOnce()
      expect(again).toBeNull()
      expect(fleet.listJobs().filter((j) => j.state === "running").length).toBe(1)
      expect(listCalls).toBe(1)

      // Let running auto clean finish, then verify empty target list returns null without creating job.
      gate.resolve(okMaint(5, 1, 1))
      await waitFor(() => fleet.listJobs().every((j) => j.state === "completed"), "auto clean completed")
      listedTargets = []
      const emptyRes = await fleet.runAutoMaintenanceOnce()
      expect(emptyRes).toBeNull()
      expect(fleet.listJobs().length).toBe(1) // no empty job created

      // dispose() clears all timers; ticks after dispose never fire and runAutoMaintenanceOnce returns null.
      await fleet.dispose()
      await fleet.dispose() // idempotent
      expect(timers.list().length).toBe(0)
      const callsAtDispose = listCalls
      timers.advance(100_000)
      expect(listCalls).toBe(callsAtDispose)
      expect(await fleet.runAutoMaintenanceOnce()).toBeNull()
    },
    TIMEOUT,
  )

  test(
    "autoMaintenance defaults schedule 300s initial and 1800s interval unref'd timers when enabled by default",
    async () => {
      const clock = makeClock()
      const timers = makeTimers(clock)
      const fb = makeBridge()
      const fleet = makeCoordinator({
        bridge: fb.bridge,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        autoMaintenance: {},
      })
      expect(timers.list().length).toBe(1)
      expect(timers.list()[0]?.ms).toBe(300_000)
      expect(timers.list()[0]?.unrefed).toBe(true)
      timers.advance(300_000)
      expect(timers.list().some((t) => t.ms === 1_800_000 && t.unrefed)).toBe(true)
      await fleet.dispose()
      expect(timers.list().length).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "dispose is prompt and non-blocking on uncooperative bridge promises and clears all timers and maintenance counts",
    async () => {
      const root = await makeRoot(["a", "b"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      const never = newGate<MaintRes>() // never resolved, bridge ignores abort signal
      const fb = makeBridge({ maintain: () => never.promise })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        maintenanceConcurrency: 1,
      })
      const job = await fleet.startJob({ action: "compact", targets: targetsIn(root, ["a", "b"]) })
      expect(findJob(fleet, job.id).activeFolderCount).toBe(1)
      expect(fleet.activeMaintenanceCount()).toBe(2)

      const started = performance.now()
      await fleet.dispose()
      const elapsed = performance.now() - started
      expect(elapsed).toBeLessThan(500)
      expect(timers.list().length).toBe(0)
      expect(fleet.activeMaintenanceCount()).toBe(0)
      expect(findJob(fleet, job.id).state).toBe("cancelled")
      expect(findJob(fleet, job.id).completedFolders).toBe(2)

      // Late settle after dispose does not resurrect work or timers.
      never.resolve(okMaint(999))
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(findJob(fleet, job.id).state).toBe("cancelled")
      expect(findJob(fleet, job.id).reclaimedBytes).toBe(0)
      expect(timers.list().length).toBe(0)
    },
    TIMEOUT,
  )
})

describe("indexing-fleet target enumeration helpers", () => {
  test(
    "listWorkspaceFolderNames and enumerateFleetTargets filter dot/ignored/symlink/special dirs and validate explicit paths safely",
    async () => {
      const root = await makeRoot(["a", "b", "c", "d", ".hidden", "node_modules", "vendor", "bower_components"])
      await symlink(path.join(root, "a"), path.join(root, "linked"), "dir")
      await writeFile(path.join(root, "loose.txt"), "not a folder", "utf8")
      await writeFile(path.join(root, ".gitignore"), "b/\n", "utf8")
      await writeFile(path.join(root, ".kilocodeignore"), "c/\n", "utf8")

      const outside = await makeTempDir("indexing-fleet-outside-")
      await symlink(outside, path.join(root, "outside-link"), "dir")

      const names = await listWorkspaceFolderNames(root)
      expect(names).toEqual(["a", "d"]) // b (.gitignore), c (.kilocodeignore), dot/special/symlink/file excluded

      const missingRootNames = await listWorkspaceFolderNames(path.join(root, "does-not-exist"))
      expect(missingRootNames).toEqual([])

      const lanceDir = path.join(root, ".lancedb")
      const cacheDir = path.join(root, ".cache")
      const enumRes = await enumerateFleetTargets({
        root,
        profile,
        lancedbDir: lanceDir,
        cacheDirectory: cacheDir,
        includeRootFallback: true,
      })
      expect(enumRes.missing).toEqual([])
      const folderRels = enumRes.targets.filter((t) => t.relPath !== "").map((t) => t.relPath)
      expect(folderRels).toEqual(["a", "d"])

      const rootTarget = enumRes.targets.find((t) => t.relPath === "")
      expect(rootTarget).toBeDefined()
      expect(rootTarget?.isRootFallback).toBe(true)
      expect(rootTarget?.ancestorRoot).toBeUndefined()
      expect(rootTarget?.unitDir).toBe(path.resolve(root))
      expect(rootTarget?.dbPath).toBe(path.join(lanceDir, computeLanceDBName(path.resolve(root), profile)))
      expect(rootTarget?.cachePath).toBe(path.join(cacheDir, computeCacheFilename(path.resolve(root), profile)))

      const aTarget = enumRes.targets.find((t) => t.relPath === "a")
      expect(aTarget?.unitDir).toBe(path.resolve(root, "a"))
      expect(aTarget?.ancestorRoot).toBe(path.resolve(root))
      expect(aTarget?.canonicalDir).toBe(await realpath(path.join(root, "a")))
      expect(aTarget?.dbPath).toBe(path.join(lanceDir, computeLanceDBName(path.resolve(root, "a"), profile)))
      expect(aTarget?.cachePath).toBe(path.join(cacheDir, computeCacheFilename(path.resolve(root, "a"), profile)))

      // Explicit relPaths: invalid/symlink/outside/missing listed in missing and NEVER widened to catalog or root.
      const explicit = await enumerateFleetTargets({
        root,
        profile,
        lancedbDir: lanceDir,
        cacheDirectory: cacheDir,
        relPaths: ["a", "../outside", "linked", "outside-link", "missing-sub"],
      })
      expect(explicit.targets.map((t) => t.relPath)).toEqual(["a"])
      expect(explicit.missing).toEqual(["../outside", "linked", "outside-link", "missing-sub"])
      expect(explicit.targets.some((t) => t.relPath === "")).toBe(false)

      // Default catalog unions validated non-ignored extraRelPaths and sorts alphabetically.
      const withExtras = await enumerateFleetTargets({
        root,
        profile,
        lancedbDir: lanceDir,
        cacheDirectory: cacheDir,
        extraRelPaths: ["b", "c", "linked", "../outside"], // b and c ignored, linked symlink, ../outside escape -> skipped
      })
      expect(withExtras.targets.map((t) => t.relPath)).toEqual(["a", "d"])
      expect(withExtras.missing).toEqual([])

      // buildFleetTarget baseline scoping matches resolveSubfolderUnits semantics.
      const baseline = await makeTempDir("indexing-fleet-baseline-")
      await mkdir(path.join(baseline, "a"), { recursive: true })
      const tWithBase = buildFleetTarget({
        workspaceRoot: root,
        relPath: "a",
        profile,
        lancedbDir: lanceDir,
        cacheDirectory: cacheDir,
        baseline,
      })
      expect(tWithBase.baseline).toBe(path.join(baseline, "a"))
      const tNoBase = buildFleetTarget({
        workspaceRoot: root,
        relPath: "b",
        profile,
        lancedbDir: lanceDir,
        cacheDirectory: cacheDir,
        baseline,
      })
      expect(tNoBase.baseline).toBeUndefined()
    },
    TIMEOUT,
  )
})

describe("indexing-fleet Wave 2A review regressions", () => {
  test(
    "deferred app clean promoted to priorityQueue keeps notBefore and wakes via defer timer to complete",
    async () => {
      const root = await makeRoot(["app"])
      const clock = makeClock()
      const timers = makeTimers(clock)
      let attempts = 0
      const fb = makeBridge({
        maintain: () => {
          attempts += 1
          if (attempts === 1) return Promise.resolve({ skipped: "scan_in_progress", ...okMaint(999, 9, 9) })
          return Promise.resolve(okMaint(123, 2, 4))
        },
      })
      const fleet = makeCoordinator({
        root,
        bridge: fb.bridge,
        maintenanceConcurrency: 1,
        now: clock.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      })

      const target = targetsIn(root, ["app"]).at(0)!
      const job = await fleet.startJob({ action: "clean", targets: [target], priorityPaths: [] })
      await waitFor(() => attempts === 1 && fleet.getMaintenanceSnapshot().items[0]?.deferrals === 1, "first deferral")

      expect(fb.maintainCalls.length).toBe(1)
      const deferred = findJob(fleet, job.id)
      expect(deferred.state).toBe("running")
      expect(deferred.queuedBackground).toBe(1)
      expect(deferred.queuedPriority).toBe(0)
      expect(timers.list().length).toBe(1)
      expect(timers.list()[0]?.ms).toBe(MAINT_DEFER_DELAY_MS)

      clock.advance(500)
      const deduped = await fleet.startJob({
        action: "clean",
        targets: [target],
        priorityPaths: ["app"],
      })
      expect(deduped.deduped).toBe(true)
      expect(deduped.id).toBe(job.id)

      // Item moved to priorityQueue while notBefore is still in the future (2s spacing not bypassed).
      const promoted = findJob(fleet, job.id)
      expect(promoted.queuedPriority).toBe(1)
      expect(promoted.queuedBackground).toBe(0)
      expect(promoted.state).toBe("running")
      expect(attempts).toBe(1)
      expect(timers.list().length).toBe(1)
      expect(timers.list()[0]?.due).toBe(clock.now() + (MAINT_DEFER_DELAY_MS - 500))

      // Advance fake clock + run scheduled timer callbacks to +2000ms with NO other pump triggers.
      timers.advance(MAINT_DEFER_DELAY_MS - 500)
      expect(attempts).toBe(2)
      await waitFor(() => findJob(fleet, job.id).state === "completed", "promoted deferred job completed")

      const done = findJob(fleet, job.id)
      expect(done.state).toBe("completed")
      expect(done.completedFolders).toBe(1)
      expect(done.failed).toBe(0)
      expect(done.errors).toEqual([])
      expect(done.reclaimedBytes).toBe(123)
      expect(done.removedFiles).toBe(2)
      expect(done.removedChunks).toBe(4)
      expect(fb.maintainOrder).toEqual(["app", "app"])
      expect(fleet.activeMaintenanceCount()).toBe(0)
      expect(checkMaintenance(fleet).items).toEqual([])
      expect(timers.list().length).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "autoMaintenance omitted or enabled false schedules zero timers while empty object schedules defaults",
    async () => {
      const root = await makeRoot(["app"])
      const c1 = makeClock()
      const c2 = makeClock()
      const c3 = makeClock()
      const t1 = makeTimers(c1)
      const t2 = makeTimers(c2)
      const t3 = makeTimers(c3)
      const fb = makeBridge()
      let listCalls = 0
      const listAutoMaintenanceTargets = async () => {
        listCalls += 1
        return targetsIn(root, ["app"])
      }

      const omitted = createIndexingFleet({
        root,
        profile,
        bridge: fb.bridge,
        now: c1.now,
        setTimer: t1.setTimer,
        clearTimer: t1.clearTimer,
        listAutoMaintenanceTargets,
      })
      fleets.push(omitted)

      const disabled = createIndexingFleet({
        root,
        profile,
        bridge: fb.bridge,
        now: c2.now,
        setTimer: t2.setTimer,
        clearTimer: t2.clearTimer,
        autoMaintenance: { enabled: false },
        listAutoMaintenanceTargets,
      })
      fleets.push(disabled)

      expect(t1.list().length).toBe(0)
      expect(t2.list().length).toBe(0)
      t1.advance(10_000_000)
      t2.advance(10_000_000)
      expect(t1.list().length).toBe(0)
      expect(t2.list().length).toBe(0)
      expect(listCalls).toBe(0)
      expect(fb.maintainCalls.length).toBe(0)

      const defaults = createIndexingFleet({
        root,
        profile,
        bridge: fb.bridge,
        now: c3.now,
        setTimer: t3.setTimer,
        clearTimer: t3.clearTimer,
        autoMaintenance: {},
        listAutoMaintenanceTargets,
      })
      fleets.push(defaults)
      expect(t3.list().length).toBe(1)
      expect(t3.list()[0]?.ms).toBe(300_000)
      t3.advance(300_000)
      expect(t3.list().some((t) => t.ms === 1_800_000)).toBe(true)
      await waitFor(() => listCalls === 1, "explicit autoMaintenance {} still runs auto tick")

      await omitted.dispose()
      await disabled.dispose()
      await defaults.dispose()
      expect(t1.list().length).toBe(0)
      expect(t2.list().length).toBe(0)
      expect(t3.list().length).toBe(0)
    },
    TIMEOUT,
  )
})
