import { describe, expect, it } from "bun:test"
import {
  buildOpenRouterRoutingPatch,
  buildOpenRouterRoutingResetPatch,
  formatThresholdInput,
  hasOpenRouterRouting,
  isPercentileThreshold,
  parsePositiveNumber,
  parseProviderSlugList,
  readOpenRouterRouting,
  readSortValue,
  toggleQuantization,
} from "../../webview-ui/src/components/settings/openrouter-routing"
import { configUnsetPaths, pruneConfigSet } from "../../webview-ui/src/utils/config-utils"

describe("openrouter-routing settings helpers", () => {
  it("reads routing preferences and sort values safely", () => {
    expect(readOpenRouterRouting({})).toEqual({})
    expect(readSortValue(undefined)).toBe("")
    expect(readSortValue("price")).toBe("price")
    expect(readSortValue({ by: "latency", partition: "none" })).toBe("latency")

    const routing = readOpenRouterRouting({
      provider: {
        openrouter: {
          options: {
            provider: {
              sort: "price",
              quantizations: ["fp8"],
              zdr: true,
            },
          },
        },
      },
    })
    expect(routing).toEqual({ sort: "price", quantizations: ["fp8"], zdr: true })
    expect(hasOpenRouterRouting(routing)).toBe(true)
    expect(hasOpenRouterRouting({})).toBe(false)
  })

  it("parses comma-separated provider slugs with deduplication and trimming", () => {
    expect(parseProviderSlugList("  deepinfra, fireworks , deepinfra ,  ")).toEqual(["deepinfra", "fireworks"])
    expect(parseProviderSlugList(" , , ")).toBeNull()
  })

  it("toggles quantization selections and returns null when empty", () => {
    const added = toggleQuantization(undefined, "fp8")
    expect(added).toEqual(["fp8"])
    const second = toggleQuantization(added, "bf16")
    expect(second).toEqual(["fp8", "bf16"])
    const removedOne = toggleQuantization(second, "fp8")
    expect(removedOne).toEqual(["bf16"])
    const cleared = toggleQuantization(removedOne, "bf16")
    expect(cleared).toBeNull()
  })

  it("parses positive numbers and rejects zero or negative input", () => {
    expect(parsePositiveNumber("")).toBeNull()
    expect(parsePositiveNumber("   ")).toBeNull()
    expect(parsePositiveNumber("50")).toBe(50)
    expect(parsePositiveNumber("2.5")).toBe(2.5)
    expect(parsePositiveNumber("0")).toBeUndefined()
    expect(parsePositiveNumber("-4")).toBeUndefined()
    expect(parsePositiveNumber("abc")).toBeUndefined()
  })

  it("produces clean config patches and unset paths when clearing sort or resetting routing", () => {
    const setSort = buildOpenRouterRoutingPatch({ sort: "price" })
    expect(configUnsetPaths(setSort)).toEqual([])
    expect(pruneConfigSet(setSort)).toEqual({
      provider: {
        openrouter: {
          options: {
            provider: { sort: "price" },
          },
        },
      },
    })

    const clearSort = buildOpenRouterRoutingPatch({ sort: null })
    expect(configUnsetPaths(clearSort)).toEqual([["provider", "openrouter", "options", "provider", "sort"]])
    expect(pruneConfigSet(clearSort)).toEqual({})

    const reset = buildOpenRouterRoutingResetPatch()
    expect(configUnsetPaths(reset)).toEqual([["provider", "openrouter", "options", "provider"]])
    expect(pruneConfigSet(reset)).toEqual({})
  })

  it("handles percentile threshold objects without rendering [object Object]", () => {
    expect(formatThresholdInput(50)).toBe("50")
    expect(formatThresholdInput(null)).toBe("")
    expect(formatThresholdInput(undefined)).toBe("")
    expect(formatThresholdInput({ p50: 50, p90: 30 })).toBe("")
    expect(isPercentileThreshold({ p50: 50 })).toBe(true)
    expect(isPercentileThreshold(50)).toBe(false)
    expect(isPercentileThreshold(null)).toBe(false)
    expect(hasOpenRouterRouting({ preferred_min_throughput: { p50: 50 } })).toBe(true)
  })
})
