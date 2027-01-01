import { describe, expect, it } from "bun:test"
import { fixture } from "../fixtures/run"

describe("PromptInput /btw interception (happy-dom)", () => {
  it("posts sendBtw without bubbles, sendCommand, session changes, or /btwfoo interception", async () => {
    await fixture("btw-prompt")
  }, 60_000)
})
