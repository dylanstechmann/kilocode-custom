import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { Instance } from "../../src/kilocode/instance"
import { Session } from "../../src/session/session"
import { MessageID, PartID } from "../../src/session/schema"
import { RecallSearch } from "../../src/kilocode/session/recall-search"
import * as KiloMcpCleanup from "../../src/kilocode/mcp/cleanup"
import * as MarketplaceRelevance from "../../src/kilocode/marketplace/relevance"
import type { MarketplaceItem } from "../../src/kilocode/marketplace/schema"
import { seedProject, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([CrossSpawnSpawner.node, Ripgrep.node, Session.node, SessionProjector.node, Database.node]),
  ),
)

function item(id: string, filename: string[]) {
  return {
    type: "agent",
    id,
    name: id,
    description: id,
    category: "development",
    content: { mode: "all", description: id, prompt: id },
    suggest_for: { filename },
  } as unknown as MarketplaceItem
}

describe("performance & security regressions", () => {
  test("sanitizeStderr redacts tokens, bearer headers, scopes, and truncates long output", () => {
    const raw =
      "GitHub MCP started token=ghp_1234567890abcdef1234567890 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload\nscopes: repo, read:org\n" +
      "A".repeat(3000)
    const clean = KiloMcpCleanup.sanitizeStderr(raw)
    expect(clean).not.toContain("ghp_1234567890abcdef1234567890")
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9")
    expect(clean).not.toContain("repo, read:org")
    expect(clean).toContain("[REDACTED]")
    expect(clean).toEndWith("...[truncated]")
    expect(clean.length).toBeLessThan(2100)
  })

  it.live("MarketplaceRelevance scans multiple plain patterns in a single ripgrep call and caches results", () =>
    Effect.gen(function* () {
      const real = yield* Ripgrep.Service
      const dir = yield* tmpdirScoped({ git: true })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(dir, "src"), { recursive: true })
        await Bun.write(path.join(dir, "package.json"), "{}")
        await Bun.write(path.join(dir, "Cargo.toml"), "")
        await Bun.write(path.join(dir, "src/app.py"), "")
      })

      let calls = 0
      const tracked: Ripgrep.Interface = {
        ...real,
        glob: (input) => {
          calls++
          return real.glob(input)
        },
      }

      const items = [
        item("node", ["package.json"]),
        item("rust", ["Cargo.toml"]),
        item("python", ["*.py"]),
        item("ruby", ["Gemfile"]),
      ]
      const first = yield* MarketplaceRelevance.detect({ ripgrep: tracked, directory: dir, items })
      expect(first.toSorted()).toEqual(["*.py", "Cargo.toml", "package.json"])
      expect(calls).toBe(1)

      const second = yield* MarketplaceRelevance.detect({ ripgrep: tracked, directory: dir, items })
      expect(second.toSorted()).toEqual(["*.py", "Cargo.toml", "package.json"])
      expect(calls).toBe(1)
    }),
  )

  it.live("MarketplaceRelevance does not cache transient errors and recovers when a leading caller is interrupted", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const items = [item("node", ["package.json"])]

      // 1. Transient error must not be cached for 60s.
      let attempt = 0
      const flaky = {
        glob: () => {
          attempt++
          if (attempt === 1) {
            return Effect.succeed({ items: [], truncated: false, partial: true, invalidPattern: false })
          }
          return Effect.succeed({
            items: [{ path: "package.json", type: "file" as const }],
            truncated: false,
            partial: false,
            invalidPattern: false,
          })
        },
      } as unknown as Ripgrep.Interface

      const first = yield* MarketplaceRelevance.detect({ ripgrep: flaky, directory: dir, items })
      expect(first).toEqual([])
      const recovered = yield* MarketplaceRelevance.detect({ ripgrep: flaky, directory: dir, items })
      expect(recovered).toEqual(["package.json"])
      expect(attempt).toBe(2)

      // 2. Interrupting the leading caller must not poison a coalesced second caller with [].
      const started = Promise.withResolvers<void>()
      let scanCount = 0
      const slowThenFast = {
        glob: () => {
          scanCount++
          if (scanCount === 1) {
            started.resolve()
            return Effect.never
          }
          return Effect.succeed({
            items: [{ path: "package.json", type: "file" as const }],
            truncated: false,
            partial: false,
            invalidPattern: false,
          })
        },
      } as unknown as Ripgrep.Interface

      const f1 = yield* Effect.forkChild(MarketplaceRelevance.detect({ ripgrep: slowThenFast, directory: dir, items }))
      yield* Effect.promise(() => started.promise)
      const f2 = yield* Effect.forkChild(MarketplaceRelevance.detect({ ripgrep: slowThenFast, directory: dir, items }))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(f1)
      const f2Result = yield* Fiber.join(f2)
      expect(f2Result).toEqual(["package.json"])
    }),
  )

  it.instance(
    "RecallSearch ASCII query skips ellipsis, NBSP, emoji, and em-dash rows while matching fullwidth NFKC and U+0130",
    () =>
      Effect.gen(function* () {
        yield* seedProject
        const { db } = yield* Database.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Unicode Noise" })
        const insertText = (text: string) =>
          Effect.gen(function* () {
            const messageID = MessageID.ascending()
            const partID = PartID.ascending()
            yield* db
              .insert(MessageTable)
              .values({
                id: messageID,
                session_id: session.id,
                data: { role: "assistant", parentID: MessageID.ascending(), time: { created: 1 } } as any,
              })
              .run()
              .pipe(Effect.orDie)
            yield* db
              .insert(PartTable)
              .values({
                id: partID,
                message_id: messageID,
                session_id: session.id,
                data: { type: "text", text } as any,
              })
              .run()
              .pipe(Effect.orDie)
          })

        // Non-matching rows full of em-dashes, arrows, curly quotes, ellipsis, NBSP, superscripts, emojis, and CJK
        for (let i = 0; i < 20; i++) {
          yield* insertText(`Thinking… step\u00a0${i} — x² → done ✅ “great” 你好世界`)
        }
        yield* insertText("Compatibility ＦＯＯ marker")
        yield* insertText("Istanbul İndex")

        // Searching "webpack" (no '.', no space, no '2', no 'i', no 'f', no 'o') must skip ALL 22 rows in SQLite!
        const miss = yield* RecallSearch.search({
          query: "webpack",
          projectID: Instance.project.id,
          directories: [Instance.worktree],
        })
        expect(miss.results).toEqual([])
        expect(miss.candidates).toBe(0)

        const hit = yield* RecallSearch.search({
          query: "foo",
          projectID: Instance.project.id,
          directories: [Instance.worktree],
        })
        expect(hit.results).toHaveLength(1)
        expect(hit.results[0]?.matches[0]?.text).toContain("ＦＯＯ")

        // Dotted capital I (U+0130) lowercases to "i\u0307" which contains ASCII "i".
        const dotted = yield* RecallSearch.search({
          query: "i",
          projectID: Instance.project.id,
          directories: [Instance.worktree],
        })
        expect(dotted.results).toHaveLength(1)

        // Ellipsis "…" NFKC-normalizes to "..." so searching "..." still matches.
        const ellipsis = yield* RecallSearch.search({
          query: "...",
          projectID: Instance.project.id,
          directories: [Instance.worktree],
        })
        expect(ellipsis.results).toHaveLength(1)
      }),
    { git: true },
  )
})
