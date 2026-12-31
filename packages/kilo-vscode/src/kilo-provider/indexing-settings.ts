import * as vscode from "vscode"
import type { IndexingProject } from "../indexing-consent"

export function buildIndexingSettingsMessage(consent = false, projects: IndexingProject[] = [], projectId?: string) {
  return {
    type: "indexingSettingsLoaded" as const,
    settings: {
      consent,
      projects,
      projectId,
    },
  }
}

export function watchIndexingConfig(post: () => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("kilo-code.new.indexing")) {
      post()
    }
  })
}
