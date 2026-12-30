import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, Logger } from "effect"
import { fileLogger } from "@opencode-ai/core/observability/logging"
import * as EventStorage from "@opencode-ai/core/kilocode/event-storage"

describe("rotating fileLogger & event-storage slimming", () => {
  test("rotates opencode.log when size exceeds maxBytes and keeps bounded backups", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kilo-log-rot-"))
    try {
      const file = path.join(dir, "opencode.log")
      const payload = "x".repeat(400)
      for (let run = 0; run < 4; run++) {
        await Effect.forEach(
          Array.from({ length: 5 }, (_, i) => i),
          (i) => Effect.logInfo(`batch-${run}-${i}-${payload}`),
        ).pipe(
          Effect.provide(Logger.layer([fileLogger(file, `run-${run}`, { maxBytes: 1024, maxFiles: 3 })])),
          Effect.scoped,
          Effect.runPromise,
        )
      }
      const names = (await fs.readdir(dir)).sort()
      expect(names).toContain("opencode.log")
      expect(names).toContain("opencode.log.1")
      expect(names).not.toContain("opencode.log.3")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  test("EventStorage.encode strips bulky filediff before/after and raw diff while keeping bounded patch", () => {
    const big = "A".repeat(10_000)
    const smallPatch = "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n"
    const oversizedPatch = "P".repeat(300 * 1024)
    const encoded = EventStorage.encode("message.part.updated", {
      sessionID: "ses_1",
      time: 123,
      part: {
        id: "prt_1",
        type: "tool",
        tool: "edit",
        state: {
          status: "completed",
          metadata: {
            diff: big,
            filediff: { file: "a.ts", before: big, after: big, additions: 1, deletions: 1, patch: smallPatch },
            files: [{ filePath: "b.ts", before: big, after: big, patch: oversizedPatch }],
            results: [{ diff: big, filediff: { file: "c.ts", before: big, after: big, patch: smallPatch } }],
            custom: "keep-me",
          },
        },
      },
    }) as { part: { state: { metadata: Record<string, any> } } }

    const meta = encoded.part.state.metadata
    expect(meta.diff).toBeUndefined()
    expect(meta.custom).toBe("keep-me")
    expect(meta.filediff).toEqual({ file: "a.ts", additions: 1, deletions: 1, patch: smallPatch })
    expect(meta.files).toEqual([{ filePath: "b.ts" }])
    expect(meta.results).toEqual([{ filediff: { file: "c.ts", patch: smallPatch } }])
  })

  test("EventStorage.encode strips oversized patches in files[] and results[] even without before/after/diff", () => {
    const oversizedPatch = "P".repeat(300 * 1024)
    const encoded = EventStorage.encode("message.part.updated", {
      sessionID: "ses_1",
      time: 123,
      part: {
        id: "prt_2",
        type: "tool",
        tool: "apply_patch",
        state: {
          status: "completed",
          metadata: {
            files: [{ filePath: "only-patch.ts", patch: oversizedPatch }],
            results: [{ filediff: { file: "only-patch-res.ts", patch: oversizedPatch } }],
          },
        },
      },
    }) as { part: { state: { metadata: Record<string, any> } } }

    const meta = encoded.part.state.metadata
    expect(meta.files).toEqual([{ filePath: "only-patch.ts" }])
    expect(meta.results).toEqual([{ filediff: { file: "only-patch-res.ts" } }])
  })

  test("fileLogger rotates safely when maxFiles is 1", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kilo-log-rot-one-"))
    try {
      const file = path.join(dir, "opencode.log")
      const payload = "y".repeat(600)
      for (let run = 0; run < 3; run++) {
        await Effect.forEach(
          Array.from({ length: 3 }, (_, i) => i),
          (i) => Effect.logInfo(`single-${run}-${i}-${payload}`),
        ).pipe(
          Effect.provide(Logger.layer([fileLogger(file, `run-${run}`, { maxBytes: 1024, maxFiles: 1 })])),
          Effect.scoped,
          Effect.runPromise,
        )
      }
      const names = (await fs.readdir(dir)).sort()
      expect(names).toEqual(["opencode.log"])
      const stat = await fs.stat(file)
      expect(stat.size).toBeLessThan(3000)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
