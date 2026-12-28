import * as vscode from "vscode"

/**
 * Read a machine/user-scoped VS Code setting via `.inspect()` so untrusted
 * workspace `.vscode/settings.json` files cannot override it.
 * Falls back to `.get()` only when a test mock omits `.inspect()`.
 */
export function inspectGlobalSetting<T>(section: string, key: string, fallback: T): T {
  const cfg = vscode.workspace.getConfiguration(section)
  if (typeof cfg.inspect === "function") {
    const inspected = cfg.inspect<T>(key)
    if (inspected !== undefined) {
      if (inspected.globalValue !== undefined) return inspected.globalValue
      if (inspected.defaultValue !== undefined) return inspected.defaultValue
      return fallback
    }
  }
  return cfg.get<T>(key, fallback)
}
