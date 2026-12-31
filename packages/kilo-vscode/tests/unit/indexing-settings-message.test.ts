import { describe, expect, it } from "bun:test"
import { buildIndexingSettingsMessage } from "../../src/kilo-provider/indexing-settings"

describe("buildIndexingSettingsMessage", () => {
  it("defaults to empty consent and project fields", () => {
    const message = buildIndexingSettingsMessage()

    expect(message.type).toBe("indexingSettingsLoaded")
    expect(message.settings.consent).toBe(false)
    expect(message.settings.projects).toEqual([])
    expect(message.settings.projectId).toBeUndefined()
  })

  it("passes through consent, projects, and projectId", () => {
    const projects = [{ id: "p1", root: "/repo", label: "repo" }]

    const message = buildIndexingSettingsMessage(true, projects, "p1")

    expect(message.settings.consent).toBe(true)
    expect(message.settings.projects).toEqual(projects)
    expect(message.settings.projectId).toBe("p1")
  })
})
