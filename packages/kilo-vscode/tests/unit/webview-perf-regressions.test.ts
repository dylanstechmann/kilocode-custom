import { describe, it } from "bun:test"
import { fixture } from "../fixtures/run"

describe("webview performance & error-state regressions", () => {
  it("verifies Notifications, Image/STT timers, background-jobs, olderError, GlobeView, and CloudSessionList", async () => {
    await fixture("webview-perf-regressions")
  }, 60_000)
})
