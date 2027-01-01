import { describe, expect, it } from "bun:test"
import { parseBtwCommand } from "../../webview-ui/src/components/chat/prompt-input-utils"

describe("parseBtwCommand", () => {
  it("recognizes a bare /btw and returns empty args", () => {
    expect(parseBtwCommand("/btw")).toBe("")
    expect(parseBtwCommand("/btw ", { name: "btw" })).toBe("")
  })

  it("strips /btw and trims whitespace/newlines", () => {
    expect(parseBtwCommand("/btw what is this?")).toBe("what is this?")
    expect(parseBtwCommand("/btw\n  why does it fail?\n")).toBe("why does it fail?")
    expect(parseBtwCommand("/btw\tquestion", { name: "btw" })).toBe("question")
  })

  it("accepts the selected btw command and rejects a different selected command", () => {
    expect(parseBtwCommand("/btw q", { name: "btw" })).toBe("q")
    expect(parseBtwCommand("/btw q", { name: "other" })).toBeUndefined()
  })

  it("does not intercept /btwfoo or other prefixes", () => {
    expect(parseBtwCommand("/btwfoo")).toBeUndefined()
    expect(parseBtwCommand("/btwfoo question")).toBeUndefined()
    expect(parseBtwCommand("/btwfoo question", { name: "btwfoo" })).toBeUndefined()
    expect(parseBtwCommand("/btw-other")).toBeUndefined()
    expect(parseBtwCommand("/rebtw x")).toBeUndefined()
    expect(parseBtwCommand("hello /btw")).toBeUndefined()
  })
})
