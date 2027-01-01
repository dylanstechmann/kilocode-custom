import { describe, expect, it } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { globeStatusPresentation } from "../../webview-ui/src/components/globe/globe-helpers"
import { formatIndexingLabel, indexingTone } from "../../webview-ui/src/context/indexing-utils"
import { fixture } from "../fixtures/run"

function status(state: "Standby" | "Complete" | "In Progress" | "Disabled" | "Error", message: string) {
  return { state, message, processedFiles: 3, totalFiles: 10, percent: 30 }
}

function rule(css: string, selector: string): string {
  for (const chunk of css.split("}")) {
    const idx = chunk.indexOf("{")
    if (idx === -1) continue
    if (chunk.slice(0, idx).trim() === selector) return chunk.slice(idx + 1)
  }
  return ""
}

describe("globeStatusPresentation", () => {
  it("labels non-running partial indexes with IDX Partial, warning tone, and resumable detail", () => {
    const message = "Partial index (1,234 chunks, resumable)"
    const view = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 1234,
      status: status("Standby", message),
    })
    expect(view).toEqual({ label: "IDX Partial", tone: "warning", detail: message, title: message })
  })

  it("falls back to a concise partial detail when cached status message is blank", () => {
    const view = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 1234,
      status: status("Standby", "   "),
    })
    expect(view.label).toBe("IDX Partial")
    expect(view.tone).toBe("warning")
    expect(view.detail).toContain("Partial index")
    expect(view.detail).toContain("resumable")
    expect(view.title).toBe(view.detail)
  })

  it("keeps complete inactive, zero-chunk inactive, and complete live standby labels unchanged", () => {
    const complete = globeStatusPresentation({
      running: false,
      complete: true,
      chunkCount: 500,
      status: status("Complete", "Indexed (500 chunks)"),
    })
    expect(complete.label).toBe("IDX Complete")
    expect(complete.tone).toBe("success")
    expect(complete.detail).toBeUndefined()

    const standby = globeStatusPresentation({
      running: true,
      complete: true,
      chunkCount: 200,
      status: status("Standby", "Watcher active"),
    })
    expect(standby.label).toBe("IDX Standby")
    expect(standby.tone).toBe("muted")
    expect(standby.detail).toBeUndefined()

    const empty = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 0,
      status: status("Disabled", "Not indexed yet."),
    })
    expect(empty.label).toBe("IDX Disabled")
    expect(empty.detail).toBeUndefined()
  })

  it("shows live labels for live scans and keeps IDX Partial only for non-live incomplete DBs", () => {
    const partialLive = globeStatusPresentation({
      running: true,
      complete: false,
      chunkCount: 200,
      partialReason: "Paused",
      status: status("In Progress", "Indexing files"),
    })
    expect(partialLive.label).toBe("IDX 30% 3/10")
    expect(partialLive.tone).toBe("warning")
    expect(partialLive.detail).toBe("Indexing files")
    expect(partialLive.title).toBe("Indexing files")

    const liveStandby = globeStatusPresentation({
      running: true,
      complete: false,
      chunkCount: 200,
      status: status("Standby", "Watcher active"),
    })
    expect(liveStandby.label).toBe("IDX Standby")
    expect(liveStandby.tone).toBe("muted")
    expect(liveStandby.detail).toBeUndefined()

    const stoppedPartial = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 200,
      partialReason: "Paused",
      status: status("Standby", "Watcher active"),
    })
    expect(stoppedPartial.label).toBe("IDX Partial")
    expect(stoppedPartial.tone).toBe("warning")
    expect(stoppedPartial.detail).toBe("Paused")
    expect(stoppedPartial.title).toBe("Paused\nWatcher active")

    const err = globeStatusPresentation({
      running: false,
      complete: false,
      chunkCount: 50,
      status: status("Error", "Request timed out after 30000ms"),
    })
    expect(err.label).toBe("IDX Error")
    expect(err.tone).toBe("error")
    expect(err.detail).toBe("Request timed out after 30000ms")
    expect(err.title).toBe("Request timed out after 30000ms")

    expect(formatIndexingLabel(status("Error", "Request timed out after 30000ms"))).toContain("Request timed out")
  })

  it("does not change global indexing label or tone semantics", () => {
    const partialStatus = status("Standby", "Partial index (1,234 chunks, resumable)")
    expect(formatIndexingLabel(partialStatus)).toBe("IDX Standby")
    expect(indexingTone(partialStatus)).toBe("muted")
  })
})

describe("Globe status layout contracts", () => {
  it("renders real Globe cards for partial, complete, standby, and busy-cached flows", async () => {
    await fixture("globe-status")
  }, 60_000)

  it("wraps and bounds badge and detail content with theme tokens in globe.css", async () => {
    const css = await readFile(path.resolve(import.meta.dir, "../../webview-ui/src/components/globe/globe.css"), "utf8")

    expect(rule(css, ".globe-card-top")).toMatch(/flex-wrap:\s*wrap/)
    expect(rule(css, ".globe-card-top")).toMatch(/min-width:\s*0/)
    expect(rule(css, ".globe-card-status")).toMatch(/min-width:\s*0/)
    expect(rule(css, ".globe-card-status")).toMatch(/max-width:\s*100%/)
    expect(rule(css, ".globe-card-name")).toMatch(/min-width:\s*0/)
    expect(rule(css, ".globe-scopes")).toMatch(/min-width:\s*0/)

    const scopePill = rule(css, ".globe-scope-pill")
    expect(scopePill).toMatch(/max-width:\s*100%/)
    expect(scopePill).toMatch(/overflow-wrap:\s*anywhere/)

    const detail = rule(css, ".globe-status-detail")
    expect(detail).toMatch(/overflow-wrap:\s*anywhere/)
    expect(detail).toMatch(/max-width:\s*100%/)
    expect(detail).toContain("--vscode-")

    const warning = rule(css, ".globe-card .indexing-status-badge--warning")
    expect(warning).toContain("--vscode-inputValidation-warningBackground")
    expect(warning).toContain("--vscode-inputValidation-warningBorder")
    expect(warning).toContain("--vscode-editorWarning-foreground")
  })
})
