import { describe, expect, test } from "bun:test"
import { isTransientFsError, withFsRetry } from "../../../../src/indexing/shared/fs-retry"

describe("fs-retry", () => {
  test("recognizes transient errno codes, serialized worker messages, and nested causes", () => {
    expect(isTransientFsError(Object.assign(new Error("read failed"), { code: "EIO" }))).toBe(true)
    expect(isTransientFsError(Object.assign(new Error("busy"), { code: "EBUSY" }))).toBe(true)
    expect(isTransientFsError(new Error("EIO: i/o error, open '/workspace/living-settlement-sim/.gitignore'"))).toBe(true)
    expect(isTransientFsError(new Error("wrapper", { cause: Object.assign(new Error("stale"), { code: "ESTALE" }) }))).toBe(true)
    expect(isTransientFsError(Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" }))).toBe(false)
    expect(isTransientFsError(Object.assign(new Error("EACCES: denied"), { code: "EACCES" }))).toBe(false)
    expect(isTransientFsError(new Error("Invalid API key"))).toBe(false)
  })

  test("retries transient failures up to maxAttempts and surfaces the last error when exhausted", async () => {
    let attempts = 0
    await expect(
      withFsRetry(
        async () => {
          attempts += 1
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" })
        },
        { maxAttempts: 3, baseDelayMs: 0 },
      ),
    ).rejects.toThrow("EIO")
    expect(attempts).toBe(3)
  })
})
