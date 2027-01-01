import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Command } from "../../../src/command"
import { Config } from "../../../src/config/config"
import { FILE_REGEX, SHELL_REGEX } from "../../../src/config/markdown"
import { provideTmpdirInstance } from "../../fixture/fixture"
import { testEffect } from "../../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Command.node, Config.node, CrossSpawnSpawner.node])))

const PORTED = [
  "plan",
  "deep-plan",
  "deep-planning",
  "deepplan",
  "review-team",
  "boost",
  "swarm",
  "teamwork",
  "learn",
  "btw",
  "goal:command",
  "exa-search",
  "web-research",
] as const

describe("ported slash commands", () => {
  it.live("seeds every ported command with one $ARGUMENTS, safe template, and agent policy", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const command = yield* Command.Service
          const names = (yield* command.list()).map((item) => item.name)
          for (const name of PORTED) expect(names).toContain(name)

          for (const name of PORTED) {
            const cmd = yield* command.get(name)
            expect(cmd?.source, name).toBe("command")
            expect(cmd?.description?.length, name).toBeGreaterThan(0)
            expect(cmd?.subtask, name).toBe(false)
            const template = yield* Effect.promise(async () => cmd!.template)
            expect(typeof template).toBe("string")
            expect(template.split("$ARGUMENTS"), name).toHaveLength(2)
            expect(template, name).not.toMatch(/\$\d+/)
            expect(template.match(SHELL_REGEX) ?? [], name).toHaveLength(0)
            expect([...template.matchAll(FILE_REGEX)], name).toHaveLength(0)
            expect(Buffer.byteLength(template, "utf8"), name).toBeLessThan(8000)
            expect(cmd?.hints, name).toEqual(["$ARGUMENTS"])
          }
          expect((yield* command.get("plan"))?.agent).toBe("plan")
          expect((yield* command.get("btw"))?.agent).toBe("ask")
          for (const name of PORTED.filter((n) => n !== "plan" && n !== "btw")) {
            expect((yield* command.get(name))?.agent, name).toBe("code")
          }
        }),
      { git: true },
    ),
  )

  it.live("lets config partially override a ported builtin and fully override with a template", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const command = yield* Command.Service
          const deep = yield* command.get("deep-plan")
          const deepTemplate = yield* Effect.promise(async () => deep!.template)
          expect(deep?.description).toBe("Custom deep plan")
          expect(deep?.model).toBe("test/model")
          expect(deepTemplate).toContain("implementation_plan.md")
          expect(deep?.hints).toEqual(["$ARGUMENTS"])

          const plan = yield* command.get("plan")
          expect(plan?.description).toBe("Custom plan")
          expect(plan?.template).toBe("Custom plan $ARGUMENTS")
          expect(plan?.hints).toEqual(["$ARGUMENTS"])
        }),
      {
        git: true,
        config: {
          command: {
            "deep-plan": { description: "Custom deep plan", model: "test/model" },
            plan: { template: "Custom plan $ARGUMENTS", description: "Custom plan" },
          },
        },
      },
    ),
  )

  it.live("lets a project command markdown file override a ported builtin", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const file = path.join(dir, ".kilo", "command", "deep-plan.md")
          yield* Effect.promise(() =>
            mkdir(path.dirname(file), { recursive: true }).then(() =>
              writeFile(
                file,
                "---\ndescription: File deep plan\nagent: plan\nsubtask: false\n---\n\nFile plan body $ARGUMENTS\n",
              ),
            ),
          )
          const command = yield* Command.Service
          const cmd = yield* command.get("deep-plan")
          expect(cmd?.description).toBe("File deep plan")
          expect(cmd?.agent).toBe("plan")
          expect(cmd?.template).toBe("File plan body $ARGUMENTS")
          expect(cmd?.hints).toEqual(["$ARGUMENTS"])
        }),
      { git: true },
    ),
  )

  it.live("resolves goal:command exactly and keeps :skill lookup separate", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const skillFile = path.join(dir, ".kilo", "skill", "review-team", "SKILL.md")
          yield* Effect.promise(() =>
            mkdir(path.dirname(skillFile), { recursive: true }).then(() =>
              writeFile(
                skillFile,
                "---\nname: review-team\ndescription: Review team skill.\n---\n\nReview team skill content.\n",
              ),
            ),
          )
          const command = yield* Command.Service
          const list = yield* command.list()

          expect(yield* command.get("goal:command")).toMatchObject({
            source: "command",
            hints: ["$ARGUMENTS"],
          })
          expect(yield* command.get("goal")).toMatchObject({ source: "command", template: "$ARGUMENTS" })
          expect(yield* command.get("goal:command:skill")).toBeUndefined()
          expect(list.filter((item) => item.name === "goal:command")).toHaveLength(1)
          expect(list.filter((item) => item.name === "goal")).toHaveLength(1)

          const review = list.filter((item) => item.name === "review-team").map((item) => item.source)
          expect(review.sort((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual(["command", "skill"])
          expect((yield* command.get("review-team"))?.source).toBe("command")
          const skill = yield* command.get("review-team:skill")
          expect(skill?.source).toBe("skill")
          expect(yield* Effect.promise(async () => skill!.template)).toContain("Review team skill content.")
        }),
      { git: true },
    ),
  )

  it.live("reserves btw for the server handler and exposes a config btw command as btw:command", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const command = yield* Command.Service
          const warnings = yield* Config.Service.use((svc) => svc.warnings())
          const clash = warnings.find((item) => item.path === "command.btw")
          expect(clash?.message).toContain('"btw" command registered by your config or a plugin')
          expect(clash?.message).toContain("Run yours as /btw:command instead.")
          expect((yield* command.get("btw"))?.source).toBe("command")
          expect((yield* command.get("btw"))?.template).not.toBe("Plugin btw $ARGUMENTS")
          expect(yield* command.get("btw:command")).toMatchObject({
            source: "command",
            template: "Plugin btw $ARGUMENTS",
          })
        }),
      { git: true, config: { command: { btw: { template: "Plugin btw $ARGUMENTS" } } } },
    ),
  )
})
