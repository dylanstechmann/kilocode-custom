import { describe, expect, it } from "bun:test"
import { fixture } from "../fixtures/run"

describe("Globe fleet DOM component contracts (happy-dom)", () => {
  it("renders canonical fleet/card states, disables external actions, posts exact payloads, respects dismissal and cleanup", async () => {
    await fixture("globe-fleet")
  }, 30_000)
})
