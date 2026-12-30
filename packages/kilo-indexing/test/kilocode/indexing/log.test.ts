import { describe, expect, spyOn, test } from "bun:test"
import { Log } from "../../../src/util/log"

describe("kilo-indexing Log", () => {
  test("always emits WARN/ERROR and serializes Errors, circular objects, and BigInts safely", () => {
    const lines: string[] = []
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0] ?? ""))
    })
    try {
      const log = Log.create({ service: "test-indexing" })
      const root = new Error("root cause")
      const err = new Error("top failure", { cause: root })
      const cyclic: Record<string, unknown> = { label: "loop", count: 42n }
      cyclic.self = cyclic

      log.error("failed indexing", { err, cyclic })
      log.warn("warning", { detail: 99n })

      expect(lines).toHaveLength(2)
      const parsedError = JSON.parse(lines[0]!)
      expect(parsedError.level).toBe("ERROR")
      expect(parsedError.err.name).toBe("Error")
      expect(parsedError.err.message).toBe("top failure")
      expect(parsedError.err.cause.message).toBe("root cause")
      expect(parsedError.cyclic.count).toBe("42")
      expect(parsedError.cyclic.self).toBe("[Circular]")

      const parsedWarn = JSON.parse(lines[1]!)
      expect(parsedWarn.level).toBe("WARN")
      expect(parsedWarn.detail).toBe("99")
    } finally {
      spy.mockRestore()
    }
  })
})
