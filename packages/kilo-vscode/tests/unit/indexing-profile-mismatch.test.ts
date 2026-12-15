import { describe, expect, it } from "bun:test"
import {
  compactIndexingOverride,
  indexingProfileMismatch,
  inheritDefaultIndexingProfilePatch,
} from "../../webview-ui/src/context/tab-config-utils"
import type { IndexingConfig } from "../../webview-ui/src/types/messages"

const base: IndexingConfig = {
  provider: "openai-compatible",
  model: "Qwen/Qwen3-Embedding-8B",
  dimension: 1024,
  fileExtensions: [".py", ".ts", ".gd"],
}

describe("indexing profile mismatch", () => {
  it("reports nothing for tabs that inherit the defaults or only change folders", () => {
    expect(indexingProfileMismatch(base, null)).toBeNull()
    expect(indexingProfileMismatch(base, { enabled: true, includePaths: ["a", "b"], watcherMode: "live" })).toBeNull()
    expect(
      indexingProfileMismatch(base, { enabled: true, provider: "openai-compatible", model: "Qwen/Qwen3-Embedding-8B", dimension: 1024 }),
    ).toBeNull()
    expect(indexingProfileMismatch(base, { fileExtensions: [".GD", "ts", ".py"] })).toBeNull()
    expect(indexingProfileMismatch(undefined, { provider: "openrouter" })).toBeNull()
  })

  it("flags a tab on a different provider, model, dimension, or file types", () => {
    const stale = indexingProfileMismatch(base, {
      enabled: true,
      provider: "openrouter",
      model: "qwen/qwen3-embedding-8b",
      dimension: 1024,
      includePaths: ["a"],
    })
    expect(stale?.fields).toEqual(["provider", "model"])
    expect(stale?.tab).toContain("openrouter qwen/qwen3-embedding-8b")
    expect(stale?.base).toContain("openai-compatible Qwen/Qwen3-Embedding-8B")

    expect(indexingProfileMismatch(base, { dimension: 4096 })?.fields).toEqual(["dimension"])
    expect(indexingProfileMismatch(base, { fileExtensions: [".md"] })?.fields).toEqual(["fileExtensions"])
  })

  it("the switch patch drops embedding overrides but keeps folders and watcher settings", () => {
    const next = compactIndexingOverride({
      enabled: true,
      provider: "openrouter",
      model: "qwen/qwen3-embedding-8b",
      dimension: 1024,
      fileExtensions: [".md"],
      includePaths: ["a", "b"],
      watcherMode: "live",
      ...inheritDefaultIndexingProfilePatch(),
    })
    expect(next).toEqual({ enabled: true, includePaths: ["a", "b"], watcherMode: "live" })
    expect(indexingProfileMismatch(base, next)).toBeNull()
  })
})
