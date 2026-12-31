import { describe, expect, test } from "bun:test"
import { normalizeIndexingStatus, type IndexingStatus } from "../../src/status"
import type { IndexingState } from "../../src/indexing/interfaces/manager"

function source(systemStatus: IndexingState, processedItems: number, totalItems: number) {
  return {
    isFeatureEnabled: true,
    isFeatureConfigured: true,
    getCurrentStatus: () => ({
      systemStatus,
      message: undefined,
      processedItems,
      totalItems,
      currentItemUnit: "files",
    }),
  }
}

describe("normalizeIndexingStatus", () => {
  test("Complete status reports full processed and total counts with 100%", () => {
    const status: IndexingStatus = normalizeIndexingStatus(source("Indexed", 20, 25))
    expect(status).toEqual({
      state: "Complete",
      message: "Index up-to-date.",
      processedFiles: 25,
      totalFiles: 25,
      percent: 100,
    })
    const over = normalizeIndexingStatus(source("Indexed", 30, 25))
    expect(over.processedFiles).toBe(30)
    expect(over.totalFiles).toBe(30)
    expect(over.percent).toBe(100)
  })

  test("non-complete states preserve current progress ratios", () => {
    const standby = normalizeIndexingStatus(source("Standby", 20, 25))
    expect(standby.state).toBe("Standby")
    expect(standby.processedFiles).toBe(20)
    expect(standby.totalFiles).toBe(25)
    expect(standby.percent).toBe(80)
  })
})
