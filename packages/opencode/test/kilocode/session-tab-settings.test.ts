import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import type { Config } from "../../src/config/config"
import { KiloIndexing } from "../../src/kilocode/indexing"
import { IndexingWorker } from "../../src/kilocode/indexing-worker-client"
import { SESSION_INDEXING_METADATA_KEY } from "../../src/kilocode/session-indexing"
import {
  SESSION_TAB_SETTINGS_METADATA_KEY,
  mergeSessionTabConfig,
  parseSessionTabConfig,
  resolveSessionTabConfig,
  sessionTabPermissionRuleset,
} from "../../src/kilocode/session-config"
import { Session } from "../../src/session/session"
import { AppRuntime } from "../../src/effect/app-runtime"
import { InstanceRef } from "../../src/effect/instance-ref"
import { Instance } from "../../src/kilocode/instance"
import * as Log from "@opencode-ai/core/util/log"
import { disposeAllInstances, provideTestInstance, tmpdir } from "../fixture/fixture"

Log.init({ print: false })

const configDir = process.env["KILO_CONFIG_DIR"]
const platform = process.env["KILO_PLATFORM"]

afterEach(async () => {
  IndexingWorker.override()
  if (configDir === undefined) delete process.env["KILO_CONFIG_DIR"]
  else process.env["KILO_CONFIG_DIR"] = configDir
  if (platform === undefined) delete process.env["KILO_PLATFORM"]
  else process.env["KILO_PLATFORM"] = platform
  await disposeAllInstances()
})

describe("per-tab session config isolation", () => {
  test("sanitizes tab settings, preserves nullable clears, and strips provider credentials", () => {
    const parsed = parseSessionTabConfig({
      config: {
        compaction: { threshold_percent: 30, context_window: 262144, auto: true },
        permission: { bash: "deny" },
        provider: {
          openrouter: {
            options: {
              apiKey: "should-be-dropped",
              baseURL: "https://evil.invalid",
              provider: { sort: "throughput", ignore: ["slow"] },
            },
          },
          openai: {
            options: { apiKey: "secret-dropped" },
          },
        },
        mcp: {
          blender: { enabled: false, command: ["rm", "-rf"] },
        },
        __proto__: { polluted: true },
      },
    })

    expect(parsed).toEqual({
      compaction: { threshold_percent: 30, context_window: 262144, auto: true },
      permission: { bash: "deny" },
      provider: {
        openrouter: {
          options: {
            provider: { sort: "throughput", ignore: ["slow"] },
          },
        },
      },
      mcp: {
        blender: { enabled: false },
      },
    } as any)

    const base = {
      compaction: { threshold_percent: 80, auto: true },
      provider: {
        openrouter: {
          options: { apiKey: "kept-secret", provider: { sort: "price" } },
        },
      },
      mcp: {
        blender: { type: "local", command: ["mcp-blender"], enabled: true },
      },
    } as unknown as Config.Info

    const merged = mergeSessionTabConfig(base, parsed)
    expect(merged.compaction?.threshold_percent).toBe(30)
    expect(merged.compaction?.context_window).toBe(262144)
    expect((merged.provider?.openrouter?.options as any)?.apiKey).toBe("kept-secret")
    expect((merged.provider?.openrouter?.options as any)?.provider).toEqual({ sort: "throughput", ignore: ["slow"] })
    expect((merged.mcp?.blender as any)?.command).toEqual(["mcp-blender"])
    expect((merged.mcp?.blender as any)?.enabled).toBe(false)

    const cleared = mergeSessionTabConfig(merged, { compaction: { threshold_percent: null, context_window: null } })
    expect(cleared.compaction?.threshold_percent).toBeNull()
    expect(cleared.compaction?.context_window).toBeNull()

    const rules = sessionTabPermissionRuleset({ [SESSION_TAB_SETTINGS_METADATA_KEY]: { config: { permission: { bash: "deny" } } } })
    expect(rules).toEqual([{ permission: "bash", pattern: "*", action: "deny" }])
  })

  test("resolves tab config along parentID chain so subagents inherit parent tab settings", async () => {
    await using tmp = await tmpdir({ git: true })
    process.env["KILO_CONFIG_DIR"] = tmp.path

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const instance = Instance.current
        const tab1 = await AppRuntime.runPromise(
          Session.Service.use((svc) =>
            svc.create({
              metadata: {
                [SESSION_TAB_SETTINGS_METADATA_KEY]: {
                  config: { compaction: { threshold_percent: 25, context_window: 128000 } },
                },
              },
            }),
          ).pipe(Effect.provideService(InstanceRef, instance)),
        )
        const child = await AppRuntime.runPromise(
          Session.Service.use((svc) => svc.create({ parentID: tab1.id })).pipe(
            Effect.provideService(InstanceRef, instance),
          ),
        )
        const tab2 = await AppRuntime.runPromise(
          Session.Service.use((svc) =>
            svc.create({
              metadata: {
                [SESSION_TAB_SETTINGS_METADATA_KEY]: {
                  config: { compaction: { threshold_percent: 75 } },
                },
              },
            }),
          ).pipe(Effect.provideService(InstanceRef, instance)),
        )

        const fromChild = await AppRuntime.runPromise(
          resolveSessionTabConfig(child.id).pipe(Effect.provideService(InstanceRef, instance)),
        )
        const fromTab2 = await AppRuntime.runPromise(
          resolveSessionTabConfig(tab2.id).pipe(Effect.provideService(InstanceRef, instance)),
        )
        expect(fromChild?.compaction).toEqual({ threshold_percent: 25, context_window: 128000 })
        expect(fromTab2?.compaction).toEqual({ threshold_percent: 75 })
      },
    })
  })
})

describe("VS Code per-tab indexing isolation without whole-workspace indexing", () => {
  test("indexes only selected subfolder on explicit tab enable even when global indexing is disabled and workspace consent is off", async () => {
    const created: string[] = []
    IndexingWorker.override((directory) => {
      created.push(directory)
      return {
        async init() {
          return {
            state: "Complete",
            message: "Indexed",
            processedFiles: 5,
            totalFiles: 5,
            percent: 100,
          }
        },
        async search() {
          return []
        },
        async dispose() {},
      }
    })

    await using tmp = await tmpdir({
      git: true,
      config: {
        plugin: ["@kilocode/kilo-indexing"],
        indexing: {
          enabled: false,
          provider: "openrouter",
          model: "qwen/qwen3-embedding-8b",
          dimension: 4096,
          vectorStore: "qdrant",
          openrouter: { apiKey: "sk-or-test" },
        },
      },
      init: async (dir) => {
        await fs.mkdir(path.join(dir, "uniStemCourseSimulators"), { recursive: true })
        await fs.mkdir(path.join(dir, "otherProject"), { recursive: true })
        await Bun.write(path.join(dir, "uniStemCourseSimulators", "sim.ts"), "export const sim = 1\n")
        await Bun.write(path.join(dir, "otherProject", "other.ts"), "export const other = 2\n")
      },
    })

    process.env["KILO_CONFIG_DIR"] = tmp.path
    process.env["KILO_PLATFORM"] = "vscode"

    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const instance = Instance.current
        await KiloIndexing.setConsent(false)

        // Unconfigured workspace / tab stays disabled and NEVER spawns a worker on tmp.path!
        const workspaceStatus = await KiloIndexing.current()
        expect(workspaceStatus.state).toBe("Disabled")
        expect(created).toEqual([])

        // Even if global consent were true, indexing.enabled: false in global config prevents whole-workspace indexing!
        await KiloIndexing.setConsent(true)
        const workspaceStatusWithConsent = await KiloIndexing.current()
        expect(workspaceStatusWithConsent.state).toBe("Disabled")
        expect(created).toEqual([])
        await KiloIndexing.setConsent(false)

        // Draft tab (inlineOverride, before any session exists) enables ONLY uniStemCourseSimulators:
        const waitComplete = async (sid?: string, override?: { enabled?: boolean; includePaths?: string[] }) => {
          const deadline = performance.now() + 2_000
          while (performance.now() < deadline) {
            const st = await KiloIndexing.current(sid, override)
            if (st.state === "Complete") return st
            await new Promise((r) => setTimeout(r, 10))
          }
          throw new Error("indexing did not reach Complete")
        }
        const draftStatus = await waitComplete(undefined, {
          enabled: true,
          includePaths: ["uniStemCourseSimulators"],
        })
        expect(draftStatus.state).toBe("Complete")
        expect(created).toHaveLength(1)
        expect(path.basename(created[0]!)).toBe("uniStemCourseSimulators")

        // Real session tab with the same folder reuses the EXACT same single worker (no duplicate!)
        const tab1 = await AppRuntime.runPromise(
          Session.Service.use((svc) =>
            svc.create({
              metadata: {
                [SESSION_INDEXING_METADATA_KEY]: {
                  enabled: true,
                  includePaths: ["uniStemCourseSimulators"],
                },
              },
            }),
          ).pipe(Effect.provideService(InstanceRef, instance)),
        )
        const tab1Status = await waitComplete(tab1.id)
        expect(tab1Status.state).toBe("Complete")
        expect(created).toHaveLength(1)

        // Tab 2 with indexing disabled stays Disabled and never indexes anything:
        const tab2 = await AppRuntime.runPromise(
          Session.Service.use((svc) =>
            svc.create({
              metadata: {
                [SESSION_INDEXING_METADATA_KEY]: { enabled: false },
              },
            }),
          ).pipe(Effect.provideService(InstanceRef, instance)),
        )
        const tab2Status = await KiloIndexing.current(tab2.id)
        expect(tab2Status.state).toBe("Disabled")
        expect(created).toHaveLength(1)
      },
    })
  })
})
