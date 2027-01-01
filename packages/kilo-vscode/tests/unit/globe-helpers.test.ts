import { describe, expect, it } from "bun:test"
import {
  buildOverrideForDatabase,
  findAutoSlicePreview,
  formatDiskBytes,
  formatDiskBytesTitle,
  globeStatusPresentation,
  isDatabaseActiveForTab,
  isRootUnitDatabase,
  validateMergeSelection,
} from "../../webview-ui/src/components/globe/globe-helpers"
import { createAgentManagerSettingsState } from "../../webview-ui/agent-manager/settings-state"
import type { VectorDatabaseEntry } from "../../webview-ui/src/types/messages"

function makeDb(overrides: Partial<VectorDatabaseEntry> = {}): VectorDatabaseEntry {
  return {
    id: "unit:projA-1234",
    name: "projA",
    kind: "unit",
    workspacePath: "/workspace/projA",
    includePaths: ["projA"],
    provider: "openrouter",
    modelId: "qwen/qwen3-embedding-8b",
    dimension: 4096,
    diskBytes: 1024 * 1024 * 10,
    chunkCount: 500,
    fileCount: 25,
    complete: true,
    modifiedAt: Date.now(),
    running: false,
    status: { state: "Complete", message: "Indexed", processedFiles: 25, totalFiles: 25, percent: 100 },
    ...overrides,
  }
}

describe("Globe Vector Database Manager helpers", () => {
  it("formats disk sizes cleanly", () => {
    expect(formatDiskBytes(0)).toBe("0 B")
    expect(formatDiskBytes(512)).toBe("512 B")
    expect(formatDiskBytes(2048)).toBe("2.0 KiB")
    expect(formatDiskBytes(5 * 1024 * 1024)).toBe("5.0 MiB")
    expect(formatDiskBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GiB")
    expect(formatDiskBytes(3 * 1024 ** 4)).toBe("3.00 TiB")
    expect(formatDiskBytes(Number.NaN)).toBe("0 B")
    expect(formatDiskBytesTitle(2.5 * 1024 ** 3)).toBe(
      `${Math.round(2.5 * 1024 ** 3).toLocaleString()} bytes · 2.50 GiB (2.68 GB decimal)`,
    )
  })

  it("builds and detects active tab overrides for unit, virtual, and physical databases", () => {
    const unitDb = makeDb()
    const physicalDb = makeDb({
      id: "snap-1",
      name: "Merged Snapshot",
      kind: "physical",
      includePaths: ["projA", "projB"],
    })

    const unitOverride = buildOverrideForDatabase(unitDb, { scannerBatchConcurrency: 20 })
    expect(unitOverride.enabled).toBe(true)
    expect(unitOverride.includePaths).toEqual(["projA"])
    expect(unitOverride.collectionId).toBeNull()
    expect(unitOverride.scannerBatchConcurrency).toBe(20)
    expect(isDatabaseActiveForTab(unitDb, unitOverride)).toBe(true)
    expect(isDatabaseActiveForTab(physicalDb, unitOverride)).toBe(false)
    expect(isDatabaseActiveForTab(unitDb, { ...unitOverride, collectionId: "other" })).toBe(false)

    const physicalOverride = buildOverrideForDatabase(physicalDb, unitOverride)
    expect(physicalOverride.collectionId).toBe("snap-1")
    expect(physicalOverride.watcherMode).toBe("manual")
    expect(isDatabaseActiveForTab(physicalDb, physicalOverride)).toBe(true)
    expect(isDatabaseActiveForTab(unitDb, physicalOverride)).toBe(false)

    const virtualDb = makeDb({ id: "virt-1", name: "Virt", kind: "virtual", includePaths: ["projA"] })
    const virtualOverride = buildOverrideForDatabase(virtualDb, unitOverride)
    expect(virtualOverride.collectionId).toBe("virt-1")
    expect(isDatabaseActiveForTab(virtualDb, virtualOverride)).toBe(true)
    expect(isDatabaseActiveForTab({ ...virtualDb, id: "virt-2" }, virtualOverride)).toBe(false)
    expect(isDatabaseActiveForTab(unitDb, virtualOverride)).toBe(false)
  })

  it("validates merge selections for count, model compatibility, and virtual-vs-physical constraints", () => {
    const a = makeDb({ id: "a", name: "projA", includePaths: ["projA"] })
    const b = makeDb({ id: "b", name: "projB", includePaths: ["projB"] })
    const diffModel = makeDb({
      id: "c",
      name: "projC",
      includePaths: ["projC"],
      provider: "openai",
      modelId: "text-embedding-3-small",
      dimension: 1536,
    })
    const snap = makeDb({ id: "s", name: "Snap", kind: "physical", includePaths: ["projA", "projB"] })
    const all = [a, b, diffModel, snap]

    expect(validateMergeSelection(all, ["a"], "virtual").ok).toBe(false)
    expect(validateMergeSelection(all, ["a", "b"], "virtual").ok).toBe(true)
    expect(validateMergeSelection(all, ["a", "b"], "physical").ok).toBe(true)
    expect(validateMergeSelection(all, ["a", "c"], "virtual").ok).toBe(false)
    expect(validateMergeSelection(all, ["a", "s"], "virtual").ok).toBe(false)
    expect(validateMergeSelection(all, ["a", "s"], "physical").ok).toBe(true)
  })

  it("switches cleanly between inline Tab Settings and inline Globe inside Agent Manager", () => {
    let closedCount = 0
    const state = createAgentManagerSettingsState({
      onClose: () => {
        closedCount += 1
      },
    })

    expect(state.open()).toBe(false)
    expect(state.globeOpen()).toBe(false)

    expect(state.handleMessage({ type: "navigate", view: "globe" })).toBe(true)
    expect(state.globeOpen()).toBe(true)
    expect(state.open()).toBe(false)

    expect(state.handleMessage({ type: "navigate", view: "settings", tab: "indexing" })).toBe(true)
    expect(state.open()).toBe(true)
    expect(state.globeOpen()).toBe(false)

    expect(state.handleMessage({ type: "action", action: "globeButtonClicked" })).toBe(true)
    expect(state.globeOpen()).toBe(true)
    expect(state.open()).toBe(false)

    expect(state.handleMessage({ type: "action", action: "globeButtonClicked" })).toBe(true)
    expect(state.globeOpen()).toBe(false)
    expect(closedCount).toBe(1)
  })

  it("detects when Create DB can auto-slice locally from an existing Whole Workspace or ancestor DB", () => {
    const whole = makeDb({
      id: "unit:ws-1234",
      name: "Whole Workspace (workspace)",
      kind: "unit",
      workspacePath: "/workspace",
      includePaths: [],
      provider: "openai-compatible",
      modelId: "Qwen/Qwen3-Embedding-8B",
      dimension: 1024,
      chunkCount: 50000,
    })
    const existingProjA = makeDb({
      id: "unit:projA-1234",
      name: "projA",
      kind: "unit",
      workspacePath: "/workspace/projA",
      includePaths: ["projA"],
      provider: "openai-compatible",
      modelId: "Qwen/Qwen3-Embedding-8B",
      dimension: 1024,
      chunkCount: 400,
    })

    // Sliceable single folder from Whole Workspace
    const preview = findAutoSlicePreview({
      databases: [whole, existingProjA],
      includePaths: ["projB"],
      provider: "openai-compatible",
      modelId: "Qwen/Qwen3-Embedding-8B",
      dimension: 1024,
    })
    expect(preview).toEqual({
      sourceNames: ["Whole Workspace (workspace)"],
      sliceableCount: 1,
      alreadyIndexedCount: 0,
    })

    // Already-indexed folder needs no slicing
    expect(
      findAutoSlicePreview({
        databases: [whole, existingProjA],
        includePaths: ["projA"],
        provider: "openai-compatible",
        modelId: "Qwen/Qwen3-Embedding-8B",
        dimension: 1024,
      }),
    ).toBeNull()

    // Nested folder slices from closest ancestor unit DB first
    const nested = findAutoSlicePreview({
      databases: [whole, existingProjA],
      includePaths: ["projA/sub"],
      provider: "openai-compatible",
      modelId: "Qwen/Qwen3-Embedding-8B",
      dimension: 1024,
    })
    expect(nested).toEqual({
      sourceNames: ["projA"],
      sliceableCount: 1,
      alreadyIndexedCount: 0,
    })

    // Mismatched dimension does not advertise auto-slice
    expect(
      findAutoSlicePreview({
        databases: [whole],
        includePaths: ["projB"],
        provider: "openai-compatible",
        modelId: "Qwen/Qwen3-Embedding-8B",
        dimension: 4096,
      }),
    ).toBeNull()
  })
})

describe("Wave 3 Globe helper rules", () => {
  const status = (state: VectorDatabaseEntry["status"]["state"], message: string): VectorDatabaseEntry["status"] => ({
    state,
    message,
    processedFiles: 10,
    totalFiles: 20,
    percent: 50,
  })

  it("maps Error to short IDX Error label with full message in title and detail", () => {
    const longMsg = `Request failed with 429 ${"x".repeat(200)}`
    const out = globeStatusPresentation({
      running: true,
      complete: false,
      chunkCount: 50,
      status: status("Error", longMsg),
    })
    expect(out.label).toBe("IDX Error")
    expect(out.tone).toBe("error")
    expect(out.detail).toBeTruthy()
    expect(out.detail!.length).toBeLessThanOrEqual(120)
    expect(out.title).toBe(longMsg)
  })

  it("keeps IDX Partial for non-live incomplete DBs only, and lets live scans fall through to live labels", () => {
    const livePartial = globeStatusPresentation({
      running: true,
      complete: false,
      chunkCount: 200,
      partialReason: "HTTP 429 rate limit",
      status: status("In Progress", "Indexing files"),
    })
    expect(livePartial.label).toBe("IDX 50% 10/20")
    expect(livePartial.tone).toBe("warning")
    expect(livePartial.detail).toBe("Indexing files")
    expect(livePartial.title).toBe("Indexing files")

    const liveStandby = globeStatusPresentation({
      running: true,
      complete: false,
      chunkCount: 200,
      status: status("Standby", "Watcher active"),
    })
    expect(liveStandby.label).toBe("IDX Standby")
    expect(liveStandby.tone).toBe("muted")
    expect(liveStandby.detail).toBeUndefined()
    expect(liveStandby.title).toBe("Watcher active")

    const stoppedPartial = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 200,
      partialReason: "HTTP 429 rate limit",
      status: status("Standby", "Indexing files"),
    })
    expect(stoppedPartial.label).toBe("IDX Partial")
    expect(stoppedPartial.tone).toBe("warning")
    expect(stoppedPartial.detail).toBe("HTTP 429 rate limit")
    expect(stoppedPartial.title).toContain("Indexing files")

    const cachedPartial = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 200,
      status: status("Complete", "Indexed (200 chunks)"),
    })
    expect(cachedPartial.label).toBe("IDX Partial")
    expect(cachedPartial.tone).toBe("warning")
    expect(cachedPartial.detail).toBe("Indexed (200 chunks)")
  })

  it("labels complete with 0 chunks as IDX Complete, never Not indexed yet", () => {
    const out = globeStatusPresentation({
      running: false,
      complete: true,
      chunkCount: 0,
      status: status("Complete", "Indexed (0 chunks)"),
    })
    expect(out.label).toBe("IDX Complete")
    expect(out.tone).toBe("success")
    expect(out.title).toBe("Indexed (0 chunks)")
  })

  it("identifies root unit DB vs folder DB vs external DB accurately", () => {
    expect(isRootUnitDatabase(makeDb({ isWholeWorkspace: true, includePaths: [] }))).toBe(true)
    expect(isRootUnitDatabase(makeDb({ isWholeWorkspace: false, includePaths: ["projA"] }))).toBe(false)
    expect(isRootUnitDatabase(makeDb({ isWholeWorkspace: false, includePaths: [] }))).toBe(false)
    expect(isRootUnitDatabase(makeDb({ kind: "virtual", isWholeWorkspace: true, includePaths: [] }))).toBe(false)
    expect(isRootUnitDatabase(makeDb({ isWholeWorkspace: true, includePaths: [], inWorkspace: false }))).toBe(false)
  })

  it("rejects external databases in validateMergeSelection even when profile matches", () => {
    const a = makeDb({ id: "a" })
    const b = makeDb({ id: "b", workspacePath: "/other/b", inWorkspace: false, isWholeWorkspace: false })
    const res = validateMergeSelection([a, b], ["a", "b"], "virtual")
    expect(res.ok).toBe(false)
    expect(res.reason).toContain("External")
    expect(validateMergeSelection([a, b], ["a"], "virtual").ok).toBe(false)
    expect(validateMergeSelection([a, b], ["a", "b"], "physical").ok).toBe(false)
  })

  it("uses only complete in-workspace sources for findAutoSlicePreview", () => {
    const partialWhole = makeDb({
      id: "pw",
      includePaths: [],
      isWholeWorkspace: true,
      complete: false,
      chunkCount: 500,
    })
    expect(
      findAutoSlicePreview({
        databases: [partialWhole],
        includePaths: ["apps/web"],
        provider: "openrouter",
        modelId: "qwen/qwen3-embedding-8b",
        dimension: 4096,
      }),
    ).toBeNull()

    const externalWhole = makeDb({
      id: "ew",
      includePaths: [],
      isWholeWorkspace: false,
      inWorkspace: false,
      complete: true,
    })
    expect(
      findAutoSlicePreview({
        databases: [externalWhole],
        includePaths: ["apps/web"],
        provider: "openrouter",
        modelId: "qwen/qwen3-embedding-8b",
        dimension: 4096,
      }),
    ).toBeNull()

    const completeWhole = makeDb({
      id: "cw",
      includePaths: [],
      isWholeWorkspace: true,
      complete: true,
      chunkCount: 500,
    })
    const preview = findAutoSlicePreview({
      databases: [partialWhole, externalWhole, completeWhole],
      includePaths: ["apps/web"],
      provider: "openrouter",
      modelId: "qwen/qwen3-embedding-8b",
      dimension: 4096,
    })
    expect(preview).not.toBeNull()
    expect(preview!.sourceNames).toEqual([completeWhole.name])
    expect(preview!.sliceableCount).toBe(1)
  })

  it("isDatabaseActiveForTab never marks external databases active even with empty includePaths override", () => {
    const extUnit = makeDb({ id: "ext-1", inWorkspace: false, isWholeWorkspace: false, includePaths: [] })
    expect(isDatabaseActiveForTab(extUnit, { enabled: true })).toBe(false)
    expect(isDatabaseActiveForTab(extUnit, { enabled: true, includePaths: [] })).toBe(false)
    const inUnit = makeDb({ id: "in-1", inWorkspace: true, isWholeWorkspace: true, includePaths: [] })
    expect(isDatabaseActiveForTab(inUnit, { enabled: true, includePaths: [] })).toBe(true)

    const extVirt = makeDb({ id: "ext-v", kind: "virtual", inWorkspace: false, includePaths: [] })
    expect(isDatabaseActiveForTab(extVirt, { enabled: true, collectionId: "ext-v" })).toBe(false)
    expect(isDatabaseActiveForTab(extUnit, { enabled: false, includePaths: [] })).toBe(false)
  })

  it("findAutoSlicePreview treats 0-chunk incomplete target DBs as sliceable matching backend skip rule", () => {
    const whole = makeDb({
      id: "whole",
      name: "Whole Workspace",
      includePaths: [],
      isWholeWorkspace: true,
      complete: true,
      chunkCount: 9000,
    })
    const emptyIncomplete = makeDb({
      id: "target-empty",
      includePaths: ["apps/web"],
      complete: false,
      chunkCount: 0,
    })
    const otherIndexed = makeDb({
      id: "target-other",
      includePaths: ["apps/other"],
      complete: true,
      chunkCount: 120,
    })

    const onlyEmpty = findAutoSlicePreview({
      databases: [whole, emptyIncomplete, otherIndexed],
      includePaths: ["apps/web"],
      provider: "openrouter",
      modelId: "qwen/qwen3-embedding-8b",
      dimension: 4096,
    })
    expect(onlyEmpty).toEqual({
      sourceNames: ["Whole Workspace"],
      sliceableCount: 1,
      alreadyIndexedCount: 0,
    })

    const mixed = findAutoSlicePreview({
      databases: [whole, emptyIncomplete, otherIndexed],
      includePaths: ["apps/web", "apps/other"],
      provider: "openrouter",
      modelId: "qwen/qwen3-embedding-8b",
      dimension: 4096,
    })
    expect(mixed).toEqual({
      sourceNames: ["Whole Workspace"],
      sliceableCount: 1,
      alreadyIndexedCount: 1,
    })

    const completeZeroChunk = makeDb({
      id: "target-zero-complete",
      includePaths: ["apps/empty"],
      complete: true,
      chunkCount: 0,
    })
    expect(
      findAutoSlicePreview({
        databases: [whole, completeZeroChunk],
        includePaths: ["apps/empty"],
        provider: "openrouter",
        modelId: "qwen/qwen3-embedding-8b",
        dimension: 4096,
      }),
    ).toBeNull()
  })
})
