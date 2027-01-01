import { describe, expect, it } from "bun:test"
import type {
  FleetJobSnapshot,
  MaintenanceQueueSnapshot,
  VectorDatabaseEntry,
} from "../../webview-ui/src/types/messages"
import {
  cardActionTooltip,
  cardActivityBadges,
  cardButtonDisabled,
  cardScopePills,
  diskTotalsLine,
  dismissJobId,
  finishedJobBanner,
  fleetCleanAllInput,
  fleetIndexAllInput,
  fleetIndexMissingInput,
  formatDurationMs,
  formatUtcTimestamp,
  isVirtualFolderActionBlocked,
  jobActionLabel,
  jobProgressPercent,
  jobProfileText,
  jobView,
  kindLabelForDatabase,
  maintenanceSummary,
  missingOrPartialFolderPaths,
  parsePriorityPaths,
  profilePresentation,
  providerLabel,
  reclaimablePill,
  relDisplayLabel,
  resolvePriorityInput,
  shouldPollFleet,
  upsertFleetJob,
  visibleFinishedJobs,
} from "../../webview-ui/src/components/globe/globe-fleet"

const MiB = 1024 * 1024
const GiB = 1024 * 1024 * 1024

function db(extra: Partial<VectorDatabaseEntry> = {}): VectorDatabaseEntry {
  return {
    id: "db-a",
    name: "alpha",
    kind: "unit",
    workspacePath: "/repo/packages/a",
    includePaths: ["packages/a"],
    provider: "openrouter",
    modelId: "qwen/qwen3-embedding-8b",
    dimension: 4096,
    diskBytes: 100 * MiB,
    chunkCount: 100,
    fileCount: 10,
    complete: true,
    running: false,
    status: { state: "Complete", message: "Indexed (100 chunks)", processedFiles: 10, totalFiles: 10, percent: 100 },
    ...extra,
  }
}

function job(extra: Partial<FleetJobSnapshot> = {}): FleetJobSnapshot {
  return {
    id: "job-1",
    workspaceRoot: "/repo",
    profile: { provider: "openrouter", modelId: "qwen/qwen3-embedding-8b", dimension: 4096 },
    action: "index",
    trigger: "manual",
    state: "running",
    startedAt: 1_000,
    updatedAt: 5_000,
    totalFolders: 5,
    completedFolders: 2,
    queuedPriority: 1,
    queuedBackground: 2,
    activeFolderCount: 1,
    active: [{ relPath: "packages/a", phase: "scan", processedFiles: 3, totalFiles: 10 }],
    priorityPaths: ["packages/a"],
    reclaimedBytes: 0,
    removedFiles: 0,
    removedChunks: 0,
    failed: 0,
    errors: [],
    includeRootFallback: false,
    ...extra,
  }
}

describe("globe-fleet priority paths", () => {
  it("trims, drops blanks, dedupes/collapses and never emits '.'", () => {
    const ok = parsePriorityPaths("  packages/opencode , packages/opencode, , packages/opencode/src ")
    expect(ok.paths).toEqual(["packages/opencode"])
    expect(ok.invalid).toEqual([])
    expect(ok.error).toBeUndefined()

    const mixed = parsePriorityPaths("./, ., a/../b, /abs, C:\\foo, ok/dir")
    expect(mixed.paths).toEqual(["ok/dir"])
    expect(mixed.invalid).toEqual(["./", ".", "a/../b", "/abs", "C:\\foo"])
    expect(mixed.error).toBeTruthy()
    expect(mixed.paths).not.toContain(".")
  })

  it("resolves priority input from tab includePaths only when draft is undefined", () => {
    expect(resolvePriorityInput(undefined, ["packages/opencode"])).toEqual({
      ok: true,
      priorityPaths: ["packages/opencode"],
    })
    expect(resolvePriorityInput("", ["packages/opencode"])).toEqual({ ok: true })
    expect(resolvePriorityInput("..", ["a"]).ok).toBe(false)
    expect(resolvePriorityInput(undefined, ["a/b"]).ok).toBe(true)
    expect(resolvePriorityInput(undefined, [".", "/abs"]).ok).toBe(false)
  })
})

describe("globe-fleet payloads and polling predicate", () => {
  it("computes missing, partial, and error folder paths excluding root, external, and virtual rows", () => {
    const databases = [
      db({ id: "root", isWholeWorkspace: true, includePaths: [] }),
      db({ id: "a", includePaths: ["a"], complete: true }),
      db({
        id: "b",
        includePaths: ["b"],
        complete: false,
        chunkCount: 10,
        status: { state: "Standby", message: "Partial", processedFiles: 5, totalFiles: 10, percent: 50 },
      }),
      db({
        id: "c",
        includePaths: ["c"],
        complete: true,
        status: { state: "Error", message: "boom", processedFiles: 1, totalFiles: 2, percent: 50 },
      }),
      db({ id: "ext", includePaths: ["ext"], inWorkspace: false, complete: false }),
      db({ id: "virt", kind: "virtual", includePaths: ["d"], complete: false }),
    ]
    const subfolders = ["a", "b", "c", "missingDir"]
    expect(missingOrPartialFolderPaths(databases, subfolders)).toEqual(["b", "c", "missingDir"])
    expect(fleetIndexMissingInput(databases, subfolders, ["packages/a"])).toEqual({
      action: "index",
      includePaths: ["b", "c", "missingDir"],
      includeRootFallback: false,
      priorityPaths: ["packages/a"],
    })
    expect(fleetIndexMissingInput(databases, subfolders)).toEqual({
      action: "index",
      includePaths: ["b", "c", "missingDir"],
      includeRootFallback: false,
    })
  })

  it("uses OR-health across duplicate folder rows, so a later complete row covers an earlier partial row", () => {
    const partial = db({
      id: "a-partial",
      includePaths: ["a"],
      complete: false,
      chunkCount: 10,
      status: { state: "Standby", message: "Partial", processedFiles: 5, totalFiles: 10, percent: 50 },
    })
    const complete = db({ id: "a-complete", includePaths: ["a"], complete: true })
    expect(missingOrPartialFolderPaths([partial, complete], ["a"])).toEqual([])
    expect(missingOrPartialFolderPaths([complete, partial], ["a"])).toEqual([])
    expect(fleetIndexMissingInput([partial, complete], ["a"])).toBeNull()
  })

  it("filters folder coverage by active embedding profile while keeping partial profiles and unknown profiles safe", () => {
    const profileA = { provider: "openrouter" as const, modelId: "qwen/qwen3-embedding-8b", dimension: 4096 }
    const profileB = { provider: "openai" as const, modelId: "text-embedding-3-small", dimension: 1536 }
    const rows = [
      db({ id: "a-db", includePaths: ["a"], provider: profileA.provider, modelId: profileA.modelId, dimension: 4096 }),
      db({ id: "b-db", includePaths: ["b"], provider: profileB.provider, modelId: profileB.modelId, dimension: 1536 }),
    ]

    expect(missingOrPartialFolderPaths(rows, ["a", "b"], profileA)).toEqual(["b"])
    expect(missingOrPartialFolderPaths(rows, ["a", "b"], profileB)).toEqual(["a"])
    expect(missingOrPartialFolderPaths(rows, ["a", "b"])).toEqual([])
    expect(missingOrPartialFolderPaths(rows, ["a", "b"], {})).toEqual([])
    expect(missingOrPartialFolderPaths(rows, ["a", "b"], { provider: "openai" })).toEqual(["a"])
    expect(missingOrPartialFolderPaths(rows, ["a", "b"], { modelId: "text-embedding-3-small" })).toEqual(["a"])
    expect(missingOrPartialFolderPaths(rows, ["a", "b"], { dimension: 4096 })).toEqual(["b"])
    expect(
      missingOrPartialFolderPaths(rows, ["a", "b"], { provider: "openrouter", modelId: "qwen/qwen3-embedding-8b" }),
    ).toEqual(["b"])

    expect(fleetIndexMissingInput([], ["b"], undefined, profileB)).toEqual({
      action: "index",
      includePaths: ["b"],
      includeRootFallback: false,
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    })
    expect(fleetIndexMissingInput(rows, ["a", "b"], ["a"], profileA)).toEqual({
      action: "index",
      includePaths: ["b"],
      includeRootFallback: false,
      provider: "openrouter",
      model: "qwen/qwen3-embedding-8b",
      dimension: 4096,
      priorityPaths: ["a"],
    })
  })

  it("returns null for Index Missing when nothing is missing/partial and builds canonical payloads for others", () => {
    const complete = [db({ includePaths: ["a"] })]
    expect(fleetIndexMissingInput(complete, ["a"])).toBeNull()
    expect(fleetIndexAllInput()).toEqual({ action: "index", includeRootFallback: false })
    expect(fleetIndexAllInput([])).toEqual({ action: "index", includeRootFallback: false })
    expect(fleetIndexAllInput(["z"])).toEqual({ action: "index", includeRootFallback: false, priorityPaths: ["z"] })
    expect(fleetCleanAllInput()).toEqual({ action: "clean" })
    const profile = { provider: "openai" as const, modelId: "text-embedding-3-small", dimension: 1536 }
    expect(fleetIndexAllInput(undefined, profile)).toEqual({
      action: "index",
      includeRootFallback: false,
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    })
    expect(fleetCleanAllInput(profile)).toEqual({
      action: "clean",
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    })
    expect(fleetIndexAllInput(["a"], {})).toEqual({ action: "index", includeRootFallback: false, priorityPaths: ["a"] })
  })

  it("shouldPollFleet polls iff visible and any In Progress card, running job, or maintenance count > 0", () => {
    const inProgress = db({
      running: true,
      status: { state: "In Progress", message: "go", processedFiles: 1, totalFiles: 2, percent: 50 },
    })
    const idleWorkerLoaded = db({
      running: true,
      status: { state: "Standby", message: "watcher", processedFiles: 1, totalFiles: 2, percent: 0 },
    })
    const base = { databases: [inProgress], visibilityState: "visible", hidden: false }
    expect(shouldPollFleet(base)).toBe(true)
    expect(shouldPollFleet({ ...base, visibilityState: "hidden" })).toBe(false)
    expect(shouldPollFleet({ ...base, visibilityState: "prerender" })).toBe(false)
    expect(shouldPollFleet({ ...base, hidden: true })).toBe(false)

    expect(shouldPollFleet({ databases: [idleWorkerLoaded], visibilityState: "visible" })).toBe(false)
    expect(shouldPollFleet({ databases: [], fleet: [job({ state: "running" })], visibilityState: "visible" })).toBe(
      true,
    )
    expect(shouldPollFleet({ databases: [], fleet: [job({ state: "completed" })], visibilityState: "visible" })).toBe(
      false,
    )
    expect(shouldPollFleet({ databases: [], activeMaintenanceCount: 1, visibilityState: "visible" })).toBe(true)
    expect(
      shouldPollFleet({
        databases: [],
        maintenance: { queued: 1, running: 0, items: [] },
        visibilityState: "visible",
      }),
    ).toBe(true)
    expect(
      shouldPollFleet({
        databases: [],
        maintenance: { queued: 0, running: 1, items: [] },
        visibilityState: "visible",
      }),
    ).toBe(true)
    expect(shouldPollFleet({ databases: [idleWorkerLoaded], visibilityState: "visible" })).toBe(false)
  })
})

describe("globe-fleet badges, labels and tooltips", () => {
  it("maps kind, provider, and profile labels accurately", () => {
    expect(kindLabelForDatabase(db({ isWholeWorkspace: true, includePaths: [] }))).toBe("Workspace Root DB")
    expect(kindLabelForDatabase(db({ isWholeWorkspace: false, includePaths: ["a"] }))).toBe("Folder DB")
    expect(kindLabelForDatabase(db({ kind: "virtual" }))).toBe("Virtual Collection")
    expect(kindLabelForDatabase(db({ kind: "physical" }))).toBe("Physical Snapshot")
    expect(providerLabel("openrouter")).toBe("OpenRouter")
    expect(providerLabel("openai-compatible")).toBe("OpenAI-Compatible")
    expect(
      profilePresentation(db({ provider: "openai-compatible", modelId: "custom-model:8b", dimension: 4096 })).text,
    ).toContain("custom-model:8b")
    expect(cardScopePills(db({ isWholeWorkspace: true, includePaths: [] }))).toEqual(["Workspace Root"])
    expect(cardScopePills(db({ includePaths: ["x", "y"] }))).toEqual(["x", "y"])
  })

  it("renders reclaimable pill only at >= 16 MiB with lastCompactedAt tooltip", () => {
    expect(reclaimablePill(db({ reclaimableBytes: 16 * MiB - 1 }))).toBeNull()
    const ts = Date.UTC(2027, 0, 1, 0, 0, 0)
    expect(formatUtcTimestamp(ts)).toBe("2027-01-01 00:00 UTC")
    const pill = reclaimablePill(db({ reclaimableBytes: 2.5 * GiB, lastCompactedAt: ts, lastReclaimedBytes: GiB }))
    expect(pill).not.toBeNull()
    expect(pill!.label).toBe("~2.50 GiB reclaimable")
    expect(pill!.title).toContain("2027-01-01 00:00 UTC")
    expect(reclaimablePill(db({ reclaimableBytes: 16 * MiB }))!.label).toBe("~16.0 MiB reclaimable")
    expect(reclaimablePill(db({ inWorkspace: false, reclaimableBytes: 64 * MiB }))).toBeNull()
    expect(reclaimablePill(db({ kind: "virtual", reclaimableBytes: 64 * MiB }))).toBeNull()
  })

  it("disables all mutating buttons on external cards via cardButtonDisabled and explains root fan-out in tooltips", () => {
    const ext = db({ inWorkspace: false, isWholeWorkspace: false })
    for (const action of ["use", "start", "pause", "rescan", "compact", "prune", "clear", "delete"] as const) {
      expect(cardButtonDisabled(ext, action, false)).toBe(true)
      expect(cardActionTooltip(ext, action)).toContain("External")
    }
    const root = db({ isWholeWorkspace: true, includePaths: [], diskBytes: 10 * MiB, chunkCount: 100 })
    expect(cardButtonDisabled(root, "start", false)).toBe(false)
    expect(cardButtonDisabled(root, "start", true)).toBe(true)
    expect(cardButtonDisabled(db({ diskBytes: 0 }), "compact", false)).toBe(true)
    expect(cardButtonDisabled(db({ chunkCount: 0 }), "prune", false)).toBe(true)
    expect(cardActionTooltip(root, "start")).toContain("root fallback")
    expect(cardActionTooltip(root, "start")).not.toContain("includeRootFallback=")
    expect(cardActionTooltip(root, "rescan")).toContain("root fallback")
    expect(cardActionTooltip(root, "rescan")).not.toContain("includeRootFallback=")
    expect(cardActionTooltip(root, "clear")).toContain("Folder databases are kept intact")
    expect(cardActionTooltip(root, "delete")).toContain("Folder databases are kept intact")
    expect(cardActionTooltip(db({ kind: "virtual" }), "delete")).toContain("kept intact")
    expect(cardActionTooltip(db({ kind: "virtual" }), "clear")).toContain("on disk")
  })
})

describe("globe-fleet progress, durations, and dismissal", () => {
  it("formats durations and progress percentages from canonical fields", () => {
    expect(formatDurationMs(0)).toBe("<1s")
    expect(formatDurationMs(500)).toBe("<1s")
    expect(formatDurationMs(42_000)).toBe("42s")
    expect(formatDurationMs(125_000)).toBe("2m 5s")
    expect(formatDurationMs(-10)).toBe("0s")
    expect(jobProgressPercent(job({ totalFolders: 0, completedFolders: 0 }))).toBe(100)
    expect(jobProgressPercent(job({ totalFolders: 3, completedFolders: 1 }))).toBe(33)
    expect(jobProgressPercent(job({ totalFolders: 3, completedFolders: 10 }))).toBe(100)
    expect(relDisplayLabel("")).toBe("Workspace root (fallback)")
    expect(jobActionLabel("clean")).toBe("Clean & compact folders")
  })

  it("jobView renders active relPaths including '' fallback, failed count, capped 5 errors, root error clarity", () => {
    const errors = Array.from({ length: 8 }, (_, i) => ({ relPath: `pkg/${i}`, message: `err-${i}` }))
    const v = jobView(
      job({
        totalFolders: 5,
        completedFolders: 2,
        failed: 7,
        errors,
        active: [
          { relPath: "packages/a", phase: "scan", processedFiles: 1, totalFiles: 4 },
          { relPath: "", phase: "compact" },
        ],
        reclaimedBytes: 2.5 * GiB,
        rootFallbackState: "running",
        includeRootFallback: true,
      }),
    )
    expect(v.countsText).toBe("2 / 5 folders")
    expect(v.percent).toBe(40)
    expect(v.activeText).toContain("packages/a (indexing 1/4)")
    expect(v.activeText).toContain("Workspace root (fallback) (compacting)")
    expect(v.queueText).toContain("1 priority · 2 background queued")
    expect(v.failedText).toBe("7 failed")
    expect(v.errors).toHaveLength(5)
    expect(v.errorsMoreText).toBe("+3 more error details")
    expect(v.rootFallbackText).toBe("Root fallback: running")
    expect(v.reclaimedText).toBe(`Reclaimed ${(2.5).toFixed(2)} GiB`)

    const rootErr = jobView(
      job({
        failed: 0,
        rootFallbackState: "error",
        includeRootFallback: true,
        errors: [{ relPath: "", message: "root fallback failed" }],
      }),
    )
    expect(rootErr.failedText).toBe("Root fallback error")
    expect(rootErr.errors[0]!.label).toBe("Workspace root (fallback)")
  })

  it("dismissal keeps banner hidden on poll and shows new job ids", () => {
    const a = job({ id: "a", state: "completed", completedAt: 300, updatedAt: 300 })
    const b = job({ id: "b", state: "cancelled", completedAt: 200, updatedAt: 200 })
    const c = job({ id: "c", state: "completed_with_errors", completedAt: 100, updatedAt: 100 })
    const r = job({ id: "r", state: "running" })
    const all = [r, a, b, c]
    expect(visibleFinishedJobs(all, new Set()).map((x) => x.id)).toEqual(["a", "b", "c"])
    const dismissed = dismissJobId(new Set<string>(), "a")
    expect(visibleFinishedJobs(all, dismissed).map((x) => x.id)).toEqual(["b", "c"])
    expect(visibleFinishedJobs(all, dismissed).map((x) => x.id)).toEqual(["b", "c"])
    const nextNew = job({ id: "d", state: "completed", completedAt: 400, updatedAt: 400 })
    expect(visibleFinishedJobs([nextNew, ...all], dismissed).map((x) => x.id)[0]).toBe("d")
    const bounded = dismissJobId(dismissJobId(dismissJobId(new Set<string>(), "1"), "2"), "3", 2)
    expect(Array.from(bounded)).toEqual(["2", "3"])

    const banner = finishedJobBanner(
      job({ state: "completed_with_errors", completedAt: 126_000, startedAt: 1_000, failed: 2, reclaimedBytes: GiB }),
    )
    expect(banner.tone).toBe("warning")
    expect(banner.detail).toContain("2 failed")
    expect(banner.detail).toContain("took 2m 5s")
  })

  it("upserts fleet jobs and summarizes maintenance including activeMaintenanceCount", () => {
    const a = job({ id: "a", completedFolders: 1 })
    const updated = upsertFleetJob([a], { ...a, completedFolders: 4 })
    expect(updated).toHaveLength(1)
    expect(updated[0]!.completedFolders).toBe(4)
    expect(upsertFleetJob([a], job({ id: "b" })).map((j) => j.id)).toEqual(["b", "a"])

    expect(maintenanceSummary({ running: 0, queued: 0, items: [] }, 0)).toBeNull()
    expect(maintenanceSummary({ running: 0, queued: 0, items: [] }, 2)).toContain("2 maintenance")
    expect(maintenanceSummary({ running: 1, queued: 3, items: [] }, 4)).toBe(
      "1 maintenance running · 3 maintenance queued",
    )
  })
})

describe("globe-fleet per-card indicators and totals", () => {
  it("maps fleet active relPath and maintenance item dbPath/unitDir to cards without active[].dbPath", () => {
    const folder = db({
      id: "f1",
      includePaths: ["packages/a"],
      dbPath: "/data/a.lance",
      workspacePath: "/repo/packages/a",
    })
    const otherFolder = db({
      id: "f2",
      includePaths: ["packages/b"],
      dbPath: "/data/b.lance",
      workspacePath: "/repo/packages/b",
    })
    const root = db({ id: "root", isWholeWorkspace: true, includePaths: [], workspacePath: "/repo" })
    const j = job({
      active: [
        { relPath: "packages/a", phase: "scan" },
        { relPath: "", phase: "scan" },
      ],
    })
    const maintenance: MaintenanceQueueSnapshot = {
      queued: 1,
      running: 1,
      items: [
        { dbPath: "/other/db.lance", kind: "prune", state: "queued", unitDir: "/repo/packages/b" },
        { dbPath: "/data/a.lance", kind: "compact", state: "running", unitDir: "/repo/packages/a" },
      ],
    }
    expect(cardActivityBadges(folder, { fleet: [j], maintenance })).toEqual(["Fleet: indexing", "Compacting"])
    expect(cardActivityBadges(otherFolder, { fleet: [j], maintenance })).toEqual(["prune queued"])
    expect(cardActivityBadges(root, { fleet: [j], maintenance })).toEqual(["Root fallback running"])
  })

  it("diskTotalsLine guards undefined breakdown fields and formats binary units", () => {
    expect(diskTotalsLine({ totalDiskBytes: 2 * GiB })).toBe("Total 2.00 GiB")
    const line = diskTotalsLine({
      totalDiskBytes: 6 * GiB,
      workspaceDiskBytes: 3 * GiB,
      snapshotDiskBytes: GiB,
      externalDiskBytes: 2 * GiB,
      reclaimableBytes: 512 * MiB,
    })
    expect(line).toBe(
      "Total 6.00 GiB · Workspace 3.00 GiB · Snapshots 1.00 GiB · External 2.00 GiB · Reclaimable 512.0 MiB",
    )
    expect(jobProfileText(job())).toContain("OpenRouter")
  })
})

describe("Wave 3 review fixes: virtual guards, prune tips, root maintenance", () => {
  const allActions = ["use", "start", "pause", "rescan", "compact", "prune", "clear", "delete"] as const
  const blockedActions = ["start", "rescan", "compact", "prune", "clear", "pause"] as const

  it("isVirtualFolderActionBlocked blocks only folder-targeting actions on empty-includePaths virtual rows", () => {
    const wholeVirt = db({ kind: "virtual", isWholeWorkspace: true, includePaths: [] })
    const sourceVirt = db({ kind: "virtual", isWholeWorkspace: false, includePaths: [] })
    for (const virt of [wholeVirt, sourceVirt]) {
      for (const action of blockedActions) {
        expect(isVirtualFolderActionBlocked(virt, action)).toBe(true)
        expect(cardButtonDisabled(virt, action, false)).toBe(true)
        expect(cardActionTooltip(virt, action)).toContain("no explicit folder scope")
        expect(cardActionTooltip(virt, action)).toContain("Fleet Controls")
      }
      for (const action of ["use", "delete"] as const) {
        expect(isVirtualFolderActionBlocked(virt, action)).toBe(false)
        expect(cardButtonDisabled(virt, action, false)).toBe(false)
      }
      expect(cardActionTooltip(virt, "delete")).toContain("kept intact")
      expect(cardButtonDisabled(virt, "use", true)).toBe(true)
      expect(cardButtonDisabled(virt, "delete", true)).toBe(true)
    }

    const scopedVirt = db({ kind: "virtual", includePaths: ["pkg/a", "pkg/b"] })
    for (const action of allActions) expect(isVirtualFolderActionBlocked(scopedVirt, action)).toBe(false)
    for (const action of allActions) {
      expect(isVirtualFolderActionBlocked(db({ kind: "unit", includePaths: [] }), action)).toBe(false)
      expect(isVirtualFolderActionBlocked(db({ kind: "physical", includePaths: [] }), action)).toBe(false)
    }
  })

  it("external tooltip precedence wins over virtual empty-scope tooltip", () => {
    const extVirt = db({ kind: "virtual", inWorkspace: false, includePaths: [] })
    for (const action of allActions) {
      expect(cardButtonDisabled(extVirt, action, false)).toBe(true)
      expect(cardActionTooltip(extVirt, action)).toContain("External workspace database")
      expect(cardActionTooltip(extVirt, action)).not.toContain("no explicit folder scope")
    }
  })

  it("non-root virtual Start/Re-scan tooltips describe configured includePaths folders and omit jargon", () => {
    const scopedVirt = db({ kind: "virtual", includePaths: ["pkg/a", "pkg/b"] })
    expect(cardActionTooltip(scopedVirt, "start")).toContain("configured folders")
    expect(cardActionTooltip(scopedVirt, "start")).toContain("not yet indexed")
    expect(cardActionTooltip(scopedVirt, "rescan")).toContain("configured folders")
    expect(cardActionTooltip(scopedVirt, "rescan")).toContain("not yet indexed")
    expect(cardActionTooltip(scopedVirt, "rescan")).not.toContain("collectionId")
    expect(cardButtonDisabled(scopedVirt, "start", false)).toBe(false)
    expect(cardButtonDisabled(scopedVirt, "rescan", false)).toBe(false)
  })

  it("prune tooltips never promise compaction for non-physical targets and humanize raw field tokens", () => {
    const targets = [
      db({ isWholeWorkspace: true, includePaths: [] }),
      db({ includePaths: ["pkg/a"] }),
      db({ kind: "virtual", includePaths: ["pkg/a"] }),
    ]
    for (const target of targets) {
      const tip = cardActionTooltip(target, "prune")
      expect(tip).not.toContain("and compact")
      expect(tip).toContain("without compacting")
      expect(tip).toContain("Compact")
    }
    const unitStart = cardActionTooltip(db({ includePaths: ["pkg/a"] }), "start")
    expect(unitStart).not.toContain("active session")
    expect(unitStart).toContain("this folder only")

    const physical = db({ kind: "physical", includePaths: ["pkg/a"] })
    expect(cardActionTooltip(physical, "prune")).toContain("and compact")

    for (const target of [...targets, physical, db({ inWorkspace: false })]) {
      for (const action of allActions) {
        const tip = cardActionTooltip(target, action)
        expect(tip).not.toContain("includeRootFallback=")
        if (action !== "use") expect(tip).not.toContain("via collectionId")
      }
    }
    expect(cardActionTooltip(targets[0]!, "start")).toContain("without scanning the root fallback database")
  })

  it("root compact and prune stay enabled at 0 bytes / 0 chunks while non-root stays gated", () => {
    const emptyRoot = db({ isWholeWorkspace: true, includePaths: [], diskBytes: 0, chunkCount: 0 })
    expect(cardButtonDisabled(emptyRoot, "compact", false)).toBe(false)
    expect(cardButtonDisabled(emptyRoot, "prune", false)).toBe(false)
    expect(cardButtonDisabled(emptyRoot, "compact", true)).toBe(true)
    expect(cardButtonDisabled(emptyRoot, "prune", true)).toBe(true)
    expect(cardButtonDisabled(db({ diskBytes: 0 }), "compact", false)).toBe(true)
    expect(cardButtonDisabled(db({ diskBytes: 0 }), "clear", false)).toBe(true)
    expect(cardButtonDisabled(db({ chunkCount: 0 }), "prune", false)).toBe(true)
  })
})
