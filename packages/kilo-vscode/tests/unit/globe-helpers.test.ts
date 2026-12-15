import { describe, expect, it } from "bun:test"
import {
  buildOverrideForDatabase,
  findAutoSlicePreview,
  formatDiskBytes,
  isDatabaseActiveForTab,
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
    expect(formatDiskBytes(2048)).toBe("2.0 KB")
    expect(formatDiskBytes(5 * 1024 * 1024)).toBe("5.0 MB")
    expect(formatDiskBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB")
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

    const physicalOverride = buildOverrideForDatabase(physicalDb, unitOverride)
    expect(physicalOverride.collectionId).toBe("snap-1")
    expect(physicalOverride.watcherMode).toBe("manual")
    expect(isDatabaseActiveForTab(physicalDb, physicalOverride)).toBe(true)
    expect(isDatabaseActiveForTab(unitDb, physicalOverride)).toBe(false)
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
