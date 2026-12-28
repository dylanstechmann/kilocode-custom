import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { chromium, type LaunchOptions } from "playwright-core"
import { exec } from "../../util/process"
import { isLinuxContainer, safeReadText, type ContainerProbe } from "./container"

export { isLinuxContainer }

export interface BrowserRuntimeProbe extends ContainerProbe {
  readdirSync?: (dirPath: string) => string[]
  userNamespaceSandbox?: boolean
  systemChromeAvailable?: boolean
  playwrightExecutablePath?: string | null
}

const SYSTEM_CHROME_PATHS = [
  "/opt/google/chrome/chrome",
  "/opt/google/chrome/google-chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
]

let cachedUserNamespaceSandbox: boolean | undefined

function effectiveEnv(
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): Record<string, string | undefined> {
  return probe?.env ?? env
}

async function readSysctl(filePath: string, probe?: BrowserRuntimeProbe): Promise<string | undefined> {
  if (probe?.readFileSync) {
    return safeReadText(filePath, probe.readFileSync)?.trim()
  }
  try {
    return (await fs.promises.readFile(filePath, "utf8")).trim()
  } catch {
    return undefined
  }
}

function canUseSandboxCache(probe?: BrowserRuntimeProbe): boolean {
  if (!probe) return true
  return (
    probe.platform === undefined &&
    probe.userNamespaceSandbox === undefined &&
    probe.readFileSync === undefined &&
    probe.existsSync === undefined &&
    probe.env === undefined
  )
}

export function hasUserNamespaceSandbox(probe?: BrowserRuntimeProbe): boolean {
  const platform = probe?.platform ?? process.platform
  if (platform !== "linux") return true
  if (probe?.userNamespaceSandbox !== undefined) return probe.userNamespaceSandbox

  const cacheable = canUseSandboxCache(probe)
  if (cacheable && cachedUserNamespaceSandbox !== undefined) {
    return cachedUserNamespaceSandbox
  }

  const readFile = probe?.readFileSync ?? fs.readFileSync
  const unprivClone = safeReadText("/proc/sys/kernel/unprivileged_userns_clone", readFile)?.trim()
  if (unprivClone === "0") {
    if (cacheable) cachedUserNamespaceSandbox = false
    return false
  }
  const maxUserNs = safeReadText("/proc/sys/user/max_user_namespaces", readFile)?.trim()
  if (maxUserNs === "0") {
    if (cacheable) cachedUserNamespaceSandbox = false
    return false
  }

  return !isLinuxContainer(probe)
}

export async function probeUserNamespaceSandbox(probe?: BrowserRuntimeProbe): Promise<boolean> {
  const platform = probe?.platform ?? process.platform
  if (platform !== "linux") return true
  if (probe?.userNamespaceSandbox !== undefined) return probe.userNamespaceSandbox

  if (!probe && cachedUserNamespaceSandbox !== undefined) {
    return cachedUserNamespaceSandbox
  }

  const unprivClone = await readSysctl("/proc/sys/kernel/unprivileged_userns_clone", probe)
  if (unprivClone === "0") {
    if (!probe) cachedUserNamespaceSandbox = false
    return false
  }
  const maxUserNs = await readSysctl("/proc/sys/user/max_user_namespaces", probe)
  if (maxUserNs === "0") {
    if (!probe) cachedUserNamespaceSandbox = false
    return false
  }

  if (probe) {
    return !isLinuxContainer(probe)
  }

  let available = true
  try {
    await exec("unshare", ["-U", "true"], { timeout: 1000 })
    available = true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    available = code === "ENOENT" ? !isLinuxContainer() : false
  }

  cachedUserNamespaceSandbox = available
  return available
}

export function isUnsandboxedPublicAllowed(
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): boolean {
  return effectiveEnv(env, probe).KILO_BROWSER_ALLOW_UNSANDBOXED_PUBLIC?.trim() === "1"
}

export function hasSystemChrome(
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): boolean {
  if (probe?.systemChromeAvailable !== undefined) return probe.systemChromeAvailable
  const platform = probe?.platform ?? process.platform
  const exists = probe?.existsSync ?? fs.existsSync
  const runtimeEnv = effectiveEnv(env, probe)
  if (platform !== "linux") return true
  if (runtimeEnv.CHROME_PATH && exists(runtimeEnv.CHROME_PATH)) return true
  return SYSTEM_CHROME_PATHS.some((candidate) => exists(candidate))
}

function parseRevision(name: string): number {
  const match = name.match(/-(\d+)$/)
  return match ? Number.parseInt(match[1]!, 10) : 0
}

function findCachedBinary(
  browsersRoot: string,
  prefix: RegExp,
  candidates: readonly string[],
  readdir: (dirPath: string) => string[],
  exists: (filePath: string) => boolean,
): string | undefined {
  let entries: string[]
  try {
    entries = readdir(browsersRoot)
  } catch {
    return undefined
  }

  const dirs = entries.filter((entry) => prefix.test(entry)).sort((a, b) => parseRevision(b) - parseRevision(a))
  for (const dir of dirs) {
    for (const rel of candidates) {
      const candidate = path.join(browsersRoot, dir, rel)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

function defaultPlaywrightPath(
  probe: BrowserRuntimeProbe | undefined,
  exists: (filePath: string) => boolean,
): string | undefined {
  if (probe?.existsSync) return undefined
  try {
    const defaultPath = chromium.executablePath()
    return defaultPath && exists(defaultPath) ? defaultPath : undefined
  } catch {
    return undefined
  }
}

function resolveBrowsersRoot(env: Record<string, string | undefined>): string {
  const explicit = env.PLAYWRIGHT_BROWSERS_PATH?.trim()
  if (explicit) return explicit
  const home = env.HOME?.trim() || os.homedir()
  return path.join(home, ".cache", "ms-playwright")
}

function findLinuxCachedChromium(
  env: Record<string, string | undefined>,
  probe: BrowserRuntimeProbe | undefined,
  exists: (filePath: string) => boolean,
): { executablePath: string; kind: "chromium" | "chromium-headless-shell" } | undefined {
  const readdir = probe?.readdirSync ?? fs.readdirSync
  const browsersRoot = resolveBrowsersRoot(env)

  const full = findCachedBinary(
    browsersRoot,
    /^chromium-\d+$/,
    ["chrome-linux64/chrome", "chrome-linux/chrome"],
    readdir,
    exists,
  )
  if (full) return { executablePath: full, kind: "chromium" }

  const headless = findCachedBinary(
    browsersRoot,
    /^chromium_headless_shell-\d+$/,
    ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-headless-shell-linux/chrome-headless-shell"],
    readdir,
    exists,
  )
  return headless ? { executablePath: headless, kind: "chromium-headless-shell" } : undefined
}

export function findPlaywrightChromium(
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): { executablePath: string; kind: "chromium" | "chromium-headless-shell" } | undefined {
  if (probe?.playwrightExecutablePath === null) return undefined
  if (typeof probe?.playwrightExecutablePath === "string") {
    return { executablePath: probe.playwrightExecutablePath, kind: "chromium" }
  }

  const runtimeEnv = effectiveEnv(env, probe)
  const exists = probe?.existsSync ?? fs.existsSync
  const envPath = runtimeEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim()
  if (envPath && exists(envPath)) {
    return { executablePath: envPath, kind: "chromium" }
  }

  const defaultPath = defaultPlaywrightPath(probe, exists)
  if (defaultPath) {
    return { executablePath: defaultPath, kind: "chromium" }
  }

  if ((probe?.platform ?? process.platform) !== "linux") return undefined
  return findLinuxCachedChromium(runtimeEnv, probe, exists)
}

function sanitizeBrowserEnv(runtimeEnv: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(runtimeEnv).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        !/proxy/i.test(entry[0]) &&
        !/(TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY)(_|$)/i.test(entry[0]),
    ),
  )
}

function resolveLaunchTarget(
  system: boolean,
  platform: NodeJS.Platform,
  runtimeEnv: Record<string, string | undefined>,
  effectiveProbe: BrowserRuntimeProbe | undefined,
  exists: (candidate: string) => boolean,
): Pick<LaunchOptions, "channel" | "executablePath"> {
  if (system) {
    const trimmed = platform === "linux" ? runtimeEnv.CHROME_PATH?.trim() : undefined
    return trimmed && exists(trimmed) ? { executablePath: trimmed } : { channel: "chrome" }
  }
  const resolved = findPlaywrightChromium(runtimeEnv, effectiveProbe)
  if (!resolved) return {}
  if (effectiveProbe?.playwrightExecutablePath !== undefined) return { executablePath: resolved.executablePath }
  try {
    return resolved.executablePath !== chromium.executablePath() ? { executablePath: resolved.executablePath } : {}
  } catch {
    return { executablePath: resolved.executablePath }
  }
}

export function options(
  system: boolean,
  port?: number,
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): LaunchOptions {
  const runtimeEnv = effectiveEnv(env, probe)
  const platform = probe?.platform ?? process.platform
  const exists = probe?.existsSync ?? fs.existsSync
  const effectiveProbe = probe ? { ...probe, env: runtimeEnv } : env === process.env ? undefined : { env: runtimeEnv }
  const noSandbox = platform === "linux" && !hasUserNamespaceSandbox(effectiveProbe)

  return {
    chromiumSandbox: !noSandbox,
    headless: true,
    env: sanitizeBrowserEnv(runtimeEnv),
    args: [
      "--no-proxy-server",
      ...(noSandbox ? ["--no-sandbox"] : []),
      ...(port ? ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`] : []),
    ],
    ...resolveLaunchTarget(system, platform, runtimeEnv, effectiveProbe, exists),
  }
}
