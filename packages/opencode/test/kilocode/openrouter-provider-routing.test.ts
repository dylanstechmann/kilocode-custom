import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { mergeDeep } from "remeda"
import { ConfigProviderV1 } from "@opencode-ai/core/v1/config/provider"
import { KilocodeConfigWriter } from "@/kilocode/config/writer"
import { ProviderTransform } from "@/provider/transform"
import type { Provider } from "@/provider/provider"
import { tmpdir } from "../fixture/fixture"

function fakeModel(overrides: Record<string, any> = {}): Provider.Model {
  return {
    id: "deepseek/deepseek-v3",
    providerID: "openrouter",
    api: {
      id: "deepseek/deepseek-v3",
      url: "https://openrouter.ai/api/v1",
      npm: "@openrouter/ai-sdk-provider",
    },
    name: "DeepSeek V3",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 128000, output: 8192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2025-01-01",
    ...overrides,
  } as Provider.Model
}

describe("OpenRouter provider routing", () => {
  test("validates typed OpenRouter provider routing schema in ConfigProviderV1.Info", () => {
    const decode = Schema.decodeUnknownSync(ConfigProviderV1.Info)
    const parsed = decode({
      options: {
        provider: {
          sort: "price",
          order: ["deepinfra", "fireworks"],
          only: ["deepinfra"],
          ignore: ["azure"],
          allow_fallbacks: false,
          require_parameters: true,
          data_collection: "deny",
          zdr: true,
          quantizations: ["fp8", "bf16"],
          preferred_min_throughput: 50,
          preferred_max_latency: 2.5,
          max_price: { prompt: 0.5, completion: 1.5 },
        },
      },
    })
    expect(parsed.options?.provider).toEqual({
      sort: "price",
      order: ["deepinfra", "fireworks"],
      only: ["deepinfra"],
      ignore: ["azure"],
      allow_fallbacks: false,
      require_parameters: true,
      data_collection: "deny",
      zdr: true,
      quantizations: ["fp8", "bf16"],
      preferred_min_throughput: 50,
      preferred_max_latency: 2.5,
      max_price: { prompt: 0.5, completion: 1.5 },
    })

    const objectSort = decode({
      options: {
        provider: {
          sort: { by: "throughput", partition: "none" },
          preferred_min_throughput: { p50: 50, p90: 30 },
          preferred_max_latency: { p50: 1.5, p99: 4 },
        },
      },
    })
    expect(objectSort.options?.provider?.sort).toEqual({ by: "throughput", partition: "none" })
    expect(objectSort.options?.provider?.preferred_min_throughput).toEqual({ p50: 50, p90: 30 })
    expect(objectSort.options?.provider?.preferred_max_latency).toEqual({ p50: 1.5, p99: 4 })

    expect(() =>
      decode({
        options: {
          provider: {
            sort: "invalid-sort",
          },
        },
      }),
    ).toThrow()

    expect(() =>
      decode({
        options: {
          provider: {
            quantizations: ["invalid-quant"],
          },
        },
      }),
    ).toThrow()
  })

  test("ProviderTransform.options emits sanitized provider routing for OpenRouter and preserves per-model overrides", () => {
    const model = fakeModel()
    const base = ProviderTransform.options({
      model,
      sessionID: "ses_1",
      providerOptions: {
        provider: {
          sort: "price",
          zdr: true,
          ignore: null,
        },
      },
    })

    expect(base.provider).toEqual({ sort: "price", zdr: true })

    // Per-model overrides deep-merge with provider-level defaults
    const merged: Record<string, any> = mergeDeep(base, { provider: { order: ["deepinfra"] } })
    expect(merged.provider).toEqual({
      sort: "price",
      zdr: true,
      order: ["deepinfra"],
    })

    // ProviderTransform.providerOptions wraps under openrouter namespace
    const wrapped = ProviderTransform.providerOptions(model, merged)
    expect(wrapped.openrouter.provider).toEqual({
      sort: "price",
      zdr: true,
      order: ["deepinfra"],
    })
  })

  test("ProviderTransform.smallOptions forwards OpenRouter provider routing alongside small-model defaults", () => {
    const googleViaOpenRouter = fakeModel({
      id: "google/gemini-2.5-flash",
      api: {
        id: "google/gemini-2.5-flash",
        url: "https://openrouter.ai/api/v1",
        npm: "@openrouter/ai-sdk-provider",
      },
    })

    const opts = ProviderTransform.smallOptions(googleViaOpenRouter, {
      provider: { sort: "throughput", data_collection: "deny" },
    })

    expect(opts).toEqual({
      provider: { sort: "throughput", data_collection: "deny" },
      reasoning: { enabled: false },
    })
  })

  test("does not leak provider routing into non-OpenRouter providers", () => {
    const anthropicModel = fakeModel({
      id: "claude-sonnet-4",
      providerID: "anthropic",
      api: {
        id: "claude-sonnet-4",
        url: "https://api.anthropic.com/v1",
        npm: "@ai-sdk/anthropic",
      },
    })

    const opts = ProviderTransform.options({
      model: anthropicModel,
      sessionID: "ses_2",
      providerOptions: {
        provider: { sort: "price" },
      },
    })
    expect(opts.provider).toBeUndefined()

    const small = ProviderTransform.smallOptions(anthropicModel, {
      provider: { sort: "price" },
    })
    expect(small.provider).toBeUndefined()
  })

  test("KilocodeConfigWriter persists and unsets OpenRouter routing including percentile thresholds cleanly", async () => {
    await using tmp = await tmpdir()
    const write = (input: { set?: Record<string, unknown>; unset?: string[][] }) =>
      KilocodeConfigWriter.write({
        directory: tmp.path,
        worktree: tmp.path,
        scope: "project",
        ...input,
      })

    const saved = await write({
      set: {
        provider: {
          openrouter: {
            options: {
              provider: {
                sort: "price",
                preferred_min_throughput: { p50: 50, p90: 30 },
                preferred_max_latency: { p50: 1.5 },
              },
            },
          },
        },
      },
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect((saved.target.raw.provider as any)?.openrouter?.options?.provider).toEqual({
      sort: "price",
      preferred_min_throughput: { p50: 50, p90: 30 },
      preferred_max_latency: { p50: 1.5 },
    })

    const clearedSort = await write({
      set: {},
      unset: [["provider", "openrouter", "options", "provider", "sort"]],
    })
    expect(clearedSort.ok).toBe(true)
    if (!clearedSort.ok) return
    expect((clearedSort.target.raw.provider as any)?.openrouter?.options?.provider).toEqual({
      preferred_min_throughput: { p50: 50, p90: 30 },
      preferred_max_latency: { p50: 1.5 },
    })

    const reset = await write({
      set: {},
      unset: [["provider", "openrouter", "options", "provider"]],
    })
    expect(reset.ok).toBe(true)
    if (!reset.ok) return
    expect((reset.target.raw.provider as any)?.openrouter?.options?.provider).toBeUndefined()
  })
})
