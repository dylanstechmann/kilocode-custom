import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { chromium, type LaunchOptions } from "playwright-core"

export interface BrowserRuntimeProbe {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  existsSync?: (filePath: string) => boolean
  readFileSync?: (filePath: string, encoding: BufferEncoding) => string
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

function safeReadText(
  filePath: string,
  readFile: (p: string, enc: BufferEncoding) => string,
): string | undefined {
  try {
    return readFile(filePath, "utf8")
  } catch {
    return undefined
  }
}

export function isLinuxContainer(
  probe?: Pick<BrowserRuntimeProbe, "platform" | "env" | "existsSync" | "readFileSync">,
): boolean {
  const platform = probe?.platform ?? process.platform
  if (platform !== "linux") return false
  const env = probe?.env ?? process.env
  const exists = probe?.existsSync ?? fs.existsSync
  const readFile = probe?.readFileSync ?? fs.readFileSync

  if (exists("/.dockerenv") || exists("/run/.containerenv")) return true
  if (env.container && env.container.trim() !== "") return true

  const cgroup = safeReadText("/proc/1/cgroup", readFile) ?? safeReadText("/proc/self/cgroup", readFile)
  if (cgroup && /(?:docker|containerd|kubepods|lxc|podman)/i.test(cgroup)) return true

  return false
}

export function hasUserNamespaceSandbox(probe?: BrowserRuntimeProbe): boolean {
  const platform = probe?.platform ?? process.platform
  if (platform !== "linux") return true
  if (probe?.userNamespaceSandbox !== undefined) return probe.userNamespaceSandbox

  if (!probe && cachedUserNamespaceSandbox !== undefined) {
    return cachedUserNamespaceSandbox
  }

  const readFile = probe?.readFileSync ?? fs.readFileSync
  const unprivClone = safeReadText("/proc/sys/kernel/unprivileged_userns_clone", readFile)?.trim()
  if (unprivClone === "0") {
    if (!probe) cachedUserNamespaceSandbox = false
    return false
  }
  const maxUserNs = safeReadText("/proc/sys/user/max_user_namespaces", readFile)?.trim()
  if (maxUserNs === "0") {
    if (!probe) cachedUserNamespaceSandbox = false
    return false
  }

  if (probe) {
    return !isLinuxContainer(probe)
  }

  let available = true
  try {
    const res = spawnSync("unshare", ["-U", "true"], { stdio: "ignore", timeout: 1000 })
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code
      available = code === "ENOENT" ? !isLinuxContainer() : false
    } else {
      available = res.status === 0
    }
  } catch {
    available = !isLinuxContainer()
  }

  cachedUserNamespaceSandbox = available
  return available
}

export function hasSystemChrome(
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): boolean {
  if (probe?.systemChromeAvailable !== undefined) return probe.systemChromeAvailable
  const platform = probe?.platform ?? process.platform
  const exists = probe?.existsSync ?? fs.existsSync
  if (platform !== "linux") return true
  if (env.CHROME_PATH && exists(env.CHROME_PATH)) return true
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

  const exists = probe?.existsSync ?? fs.existsSync
  const envPath = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim()
  if (envPath && exists(envPath)) {
    return { executablePath: envPath, kind: "chromium" }
  }

  const defaultPath = defaultPlaywrightPath(probe, exists)
  if (defaultPath) {
    return { executablePath: defaultPath, kind: "chromium" }
  }

  if ((probe?.platform ?? process.platform) !== "linux") return undefined
  return findLinuxCachedChromium(env, probe, exists)
}

export function options(
  system: boolean,
  port?: number,
  env: Record<string, string | undefined> = process.env,
  probe?: BrowserRuntimeProbe,
): LaunchOptions {
  const noSandbox = (probe?.platform ?? process.platform) === "linux" && !hasUserNamespaceSandbox(probe)
  const resolved = !system ? findPlaywrightChromium(env, probe) : undefined
  const shouldSetExecutable =
    resolved !== undefined &&
    (probe?.playwrightExecutablePath !== undefined ||
      (() => {
        try {
          return resolved.executablePath !== chromium.executablePath()
        } catch {
          return true
        }
      })())

  return {
    chromiumSandbox: !noSandbox,
    headless: true,
    env: Object.fromEntries(
      Object.entries(env).filter(
        ([key, value]) =>
          typeof value === "string" &&
          !/proxy/i.test(key) &&
          !/(TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY)(_|$)/i.test(key),
      ),
    ),
    args: [
      "--no-proxy-server",
      ...(noSandbox ? ["--no-sandbox"] : []),
      ...(port ? ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`] : []),
    ],
    ...(system ? { channel: "chrome" } : shouldSetExecutable ? { executablePath: resolved.executablePath } : {}),
  }
}
