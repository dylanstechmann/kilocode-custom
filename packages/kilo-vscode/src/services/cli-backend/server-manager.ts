import { type ChildProcess } from "child_process"
import { spawn } from "../../util/process"
import * as crypto from "crypto"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"
import { inspectGlobalSetting } from "../../shared/machine-setting"
import { resolveLocalBwrapEnv, resolveTreeSitterEnv } from "./cli-resources"
import { t } from "./i18n"
import { ensureServerCwd, scanServerPort } from "./server-utils"
import { organizationEnv, WORKSPACE_ORGANIZATION_KEY } from "./workspace-organization"

export interface ServerInstance {
  port: number
  password: string
  process: ChildProcess
}

export interface ServerDiscoveryInfo {
  version: 1
  pid: number
  childPid: number | undefined
  port: number
  username: "kilo"
  password: string
  directory: string
  startedAt: string
}

const STARTUP_TIMEOUT_SECONDS = 30
const STARTUP_OUTPUT_LIMIT = 1024
const MAX_STDERR_LINES = 100
const MAX_LINE_BYTES = 4096
const MAX_STDERR_BYTES = 32 * 1024

type WorkspaceFolderLike = { uri: { fsPath: string } }
type ServerExitListener = (code: number | null, signal: NodeJS.Signals | null) => void
type KillFn = (pid: number, signal?: NodeJS.Signals | number) => boolean | void

const defaultKill: KillFn = (pid, signal) => process.kill(pid, signal)

export interface ServerManagerDeps {
  spawn?: typeof spawn
  stateDir?: string
  kill?: KillFn
}

function isAsciiLocale(value: string | undefined): boolean {
  if (!value) return false
  const trimmed = value.trim()
  return /^(?:C|POSIX)(?:\.(?:US-)?ASCII)?$/i.test(trimmed)
}

export function resolveLocaleEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  const utf8Fallback = platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8"
  if (!next.LANG || next.LANG.trim() === "" || isAsciiLocale(next.LANG)) {
    next.LANG = utf8Fallback
  }
  if (isAsciiLocale(next.LC_ALL)) {
    delete next.LC_ALL
  }
  if (isAsciiLocale(next.LC_CTYPE)) {
    delete next.LC_CTYPE
  }
  return next
}

export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (secret) {
      out = out.replaceAll(secret, "[REDACTED]")
    }
  }
  return out
    .replace(/\bKILO_SERVER_PASSWORD=[^\s"'`]+/g, "KILO_SERVER_PASSWORD=[REDACTED]")
    .replace(/\bKILO_BROWSER_BROKER_TOKEN=[^\s"'`]+/g, "KILO_BROWSER_BROKER_TOKEN=[REDACTED]")
    .replace(
      /(\b[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET|PASSWORD|PRIVATE_KEY)\s*=\s*)[^\s"'`]+/g,
      "$1[REDACTED]",
    )
    .replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/((?:https?|socks5h?|socks4a?|wss?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    .replace(
      /\b(?:sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      "[REDACTED]",
    )
    .replace(/(\b(?:api[_-]?key|x-api-key)\s*[:=]\s*["']?)[A-Za-z0-9._-]{8,}(["']?)/gi, "$1[REDACTED]$2")
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const buf = Buffer.from(text, "utf8")
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString("utf8")
}

function createLineBuffer(maxBytes: number, onLine: (line: string) => void) {
  let buf = ""
  let truncated = false
  const emit = (raw: string) => {
    const line = truncated ? `${raw} [truncated]` : raw
    truncated = false
    onLine(line)
  }
  return {
    push(chunk: string) {
      const combined = buf + chunk
      const parts = combined.split(/\r?\n/)
      const tail = parts.pop() ?? ""
      for (const part of parts) {
        if (Buffer.byteLength(part, "utf8") > maxBytes) {
          truncated = true
          emit(truncateUtf8(part, maxBytes))
          continue
        }
        emit(part)
      }
      if (Buffer.byteLength(tail, "utf8") > maxBytes) {
        buf = truncateUtf8(tail, maxBytes)
        truncated = true
        return
      }
      buf = tail
    },
    flush() {
      if (buf === "" && !truncated) return
      const pending = buf
      buf = ""
      emit(pending)
    },
  }
}

export function resolveKiloStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome = env.XDG_STATE_HOME?.trim()
    ? path.resolve(env.XDG_STATE_HOME.trim())
    : path.join(os.homedir(), ".local", "state")
  return path.join(stateHome, "kilo")
}

export function isPidAlive(pid: unknown, killFn: KillFn = defaultKill): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false
  try {
    killFn(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH"
  }
}

export function ensureSecureStateDir(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
    }
    const stat = fs.lstatSync(dirPath)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      console.warn("[Kilo New] ServerManager: Refusing unsafe non-directory or symlink state directory:", dirPath)
      return false
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      console.warn("[Kilo New] ServerManager: Refusing state directory not owned by current user:", dirPath)
      return false
    }
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) {
      fs.chmodSync(dirPath, 0o700)
      const rechecked = fs.lstatSync(dirPath)
      if ((rechecked.mode & 0o777) !== 0o700) {
        console.warn("[Kilo New] ServerManager: State directory permissions are not 0700:", dirPath)
        return false
      }
    }
    return true
  } catch (err) {
    console.warn("[Kilo New] ServerManager: Failed to prepare secure state directory:", err)
    return false
  }
}

function unlinkQuiet(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[Kilo New] ServerManager: Failed to unlink stale file:", filePath, err)
    }
  }
}

export function pruneStaleDiscoveryFiles(dirPath: string, killFn: KillFn = defaultKill): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(dirPath)
  } catch {
    return
  }

  for (const name of entries) {
    const fullPath = path.join(dirPath, name)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(fullPath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue

    const tmpMatch = name.match(/^\.vscode-server-(\d+)\..+\.tmp$/)
    if (tmpMatch) {
      const pid = Number.parseInt(tmpMatch[1]!, 10)
      if (!isPidAlive(pid, killFn)) unlinkQuiet(fullPath)
      continue
    }

    if (!/^vscode-server-\d+\.json$/.test(name)) continue
    let remove = false
    try {
      const raw = fs.readFileSync(fullPath, "utf8")
      const parsed = JSON.parse(raw) as { pid?: unknown; childPid?: unknown }
      if (!isPidAlive(parsed?.pid, killFn) && !isPidAlive(parsed?.childPid, killFn)) {
        remove = true
      }
    } catch {
      remove = true
    }

    if (remove) unlinkQuiet(fullPath)
  }
}

export function writeDiscoveryFile(
  dirPath: string,
  info: ServerDiscoveryInfo,
  killFn: KillFn = defaultKill,
): string | undefined {
  if (!ensureSecureStateDir(dirPath)) return undefined
  pruneStaleDiscoveryFiles(dirPath, killFn)

  const targetPath = path.join(dirPath, `vscode-server-${info.pid}.json`)
  const tmpPath = path.join(dirPath, `.vscode-server-${info.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`)
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(info, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    })
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600)
    }
    fs.renameSync(tmpPath, targetPath)
    return targetPath
  } catch (err) {
    unlinkQuiet(tmpPath)
    console.warn("[Kilo New] ServerManager: Failed to write server discovery file:", err)
    return undefined
  }
}

export function removeDiscoveryFile(filePath: string | null | undefined, expectedChildPid?: number): void {
  if (!filePath) return
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return
    if (expectedChildPid !== undefined) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { childPid?: unknown }
        if (parsed.childPid !== undefined && parsed.childPid !== expectedChildPid) {
          return
        }
      } catch {
        // Unreadable or corrupt file owned by our PID filename; proceed with cleanup
      }
    }
    fs.unlinkSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[Kilo New] ServerManager: Failed to remove server discovery file:", err)
    }
  }
}

export function resolveServerCwd(folders: readonly WorkspaceFolderLike[] | undefined, storage: string): string {
  return folders?.[0]?.uri.fsPath ?? storage
}

export function resolveIndexingEnv(folders: readonly WorkspaceFolderLike[] | undefined): Record<string, string> {
  if (folders && folders.length > 0) return {}
  return { KILO_DISABLE_CODEBASE_INDEXING: "vscode-no-workspace" }
}

export function resolveManagedServerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    KILO_DISABLE_CHANNEL_DB: "true",
    // VS Code does not consume the backend's file.watcher.updated events.
    KILO_EXPERIMENTAL_DISABLE_FILEWATCHER: "true",
  }
}

export function resolveClaudeMigrationEnv(env: NodeJS.ProcessEnv, enabled: boolean): string {
  return env.KILO_EXPERIMENTAL_CLAUDE_MIGRATION ?? String(enabled)
}

function buildSpawnErrorLines(err: NodeJS.ErrnoException): string[] {
  const spawnErr = err as NodeJS.ErrnoException & { spawnargs?: string[] }
  return [
    `Error: ${err.message}`,
    ...(err.code ? [`Code: ${err.code}`] : []),
    ...(err.errno !== undefined ? [`Errno: ${err.errno}`] : []),
    ...(err.syscall ? [`Syscall: ${err.syscall}`] : []),
    ...(err.path ? [`Path: ${err.path}`] : []),
    ...(Array.isArray(spawnErr.spawnargs) ? [`Spawn args: ${JSON.stringify(spawnErr.spawnargs)}`] : []),
  ]
}

export class ServerManager {
  private instance: ServerInstance | null = null
  private startupPromise: Promise<ServerInstance> | null = null
  private pendingProcess: ChildProcess | null = null
  private abortStartup: (() => void) | null = null
  private disposed = false
  private disposePromise: Promise<void> | null = null
  private discoveryFile: string | null = null
  private discoveryChildPid: number | undefined

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onExit?: ServerExitListener,
    private readonly env?: () => Promise<Record<string, string>>,
    private readonly deps: ServerManagerDeps = {},
  ) {}

  /**
   * The live CLI process, or null before start and after exit. Its identity is stable while one process serves and
   * changes only when a replacement process starts.
   */
  getInstance(): ServerInstance | null {
    return this.instance
  }

  /**
   * Get or start the server instance
   */
  async getServer(): Promise<ServerInstance> {
    console.log("[Kilo New] ServerManager: 🔍 getServer called")
    if (this.disposed) {
      throw new Error("ServerManager has been disposed")
    }
    if (this.instance) {
      console.log("[Kilo New] ServerManager: ♻️ Returning existing instance:", { port: this.instance.port })
      return this.instance
    }

    if (this.startupPromise) {
      console.log("[Kilo New] ServerManager: ⏳ Startup already in progress, waiting...")
      return this.startupPromise
    }

    console.log("[Kilo New] ServerManager: 🚀 Starting new server instance...")
    this.startupPromise = this.startServer()
    try {
      const server = await this.startupPromise
      if (this.disposed) {
        this.terminateProcess(server.process)
        removeDiscoveryFile(this.discoveryFile, server.process.pid)
        this.discoveryFile = null
        this.discoveryChildPid = undefined
        throw new Error("ServerManager has been disposed")
      }
      const active = this.getInstance()
      if (server.process.exitCode !== null || server.process.signalCode !== null || active !== server) {
        if (active === server) this.instance = null
        throw new Error("CLI server exited immediately after startup")
      }
      console.log("[Kilo New] ServerManager: ✅ Server started successfully:", { port: server.port })
      return server
    } finally {
      this.startupPromise = null
    }
  }

  private buildSpawnEnv(
    password: string,
    folders: readonly WorkspaceFolderLike[] | undefined,
    extraEnv: Record<string, string> | undefined,
  ): NodeJS.ProcessEnv {
    const claudeCompat = inspectGlobalSetting<boolean>("kilo-code.new", "claudeCodeCompat", false) === true
    const inheritedEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
    const claudeMigration = resolveClaudeMigrationEnv(
      inheritedEnv,
      inspectGlobalSetting<boolean>("kilo-code.new", "experimental.claudeMigration", false) === true,
    )
    const indexingEnv = resolveIndexingEnv(folders)
    const localCli =
      this.context.extensionMode === vscode.ExtensionMode.Development ||
      fs.existsSync(path.join(this.context.extensionPath, "bin", ".cli-version"))
    const bwrapEnv = process.env.KILO_BWRAP_PATH ? {} : resolveLocalBwrapEnv(this.context.extensionPath, localCli)
    // TLS / corporate-proxy support:
    //   - Default NODE_USE_SYSTEM_CA=1 so the bundled Bun CLI trusts the OS
    //     trust store (Windows cert store, macOS keychain, Linux /etc/ssl).
    //     Mirrors VS Code's `http.systemCertificates` default (true).
    //   - Allow users behind MITM proxies to point at a custom CA bundle via
    //     `kilo-code.new.extraCaCerts` (NODE_EXTRA_CA_CERTS).
    //   - Honor VS Code's `http.proxyStrictSSL=false` as an explicit opt-out
    //     from verification, matching what VS Code already does for its own
    //     requests. Users explicitly set that; we don't flip it ourselves.
    // All three are overridable by the user's environment.
    const rawExtraCaCerts = inspectGlobalSetting<unknown>("kilo-code.new", "extraCaCerts", "")
    const extraCaCerts = typeof rawExtraCaCerts === "string" ? rawExtraCaCerts.trim() : ""
    const proxyStrictSSL = vscode.workspace.getConfiguration("http").get<boolean>("proxyStrictSSL", true)
    const spawnEnv = resolveLocaleEnv({
      NODE_USE_SYSTEM_CA: "1",
      ...(extraCaCerts && { NODE_EXTRA_CA_CERTS: extraCaCerts }),
      ...(!proxyStrictSSL && { NODE_TLS_REJECT_UNAUTHORIZED: "0" }),
      ...resolveManagedServerEnv(process.env),
      // VS Code's http.proxy / http.noProxy settings are not reflected in
      // process.env, so spawned children bypass the user's configured proxy
      // and fail behind corporate firewalls. Forward them as the standard
      // HTTP_PROXY / HTTPS_PROXY / NO_PROXY env vars that Bun's fetch and
      // most HTTP clients already respect.
      ...buildProxyEnv(),
      // Force mimalloc (the allocator Bun ships with) to return freed pages
      // to the OS immediately instead of retaining them in its arenas.
      // Without this, Bun.spawn's piped stdio accumulates ~2 MB of native
      // RSS per call on Windows, causing the Agent Manager (which polls git
      // once per second per worktree) to reach multi-GB RSS in minutes.
      // See oven-sh/bun#18265 and Jarred's workaround note in #21560.
      MIMALLOC_PURGE_DELAY: "0",
      KILO_SERVER_PASSWORD: password,
      // The CLI watches this PID and exits if the extension host is hard-killed without a
      // chance to run dispose(), so it is never orphaned. See parent-watchdog.ts.
      KILO_PARENT_PID: String(process.pid),
      KILO_CLIENT: "vscode",
      KILO_ENABLE_QUESTION_TOOL: "true",
      KILOCODE_FEATURE: "vscode-extension",
      ...indexingEnv,
      ...organizationEnv(this.context.workspaceState.get(WORKSPACE_ORGANIZATION_KEY)),
      KILO_APP_NAME: "kilo-code",
      KILO_EDITOR_NAME: vscode.env.appName,
      KILO_PLATFORM: "vscode",
      KILO_MACHINE_ID: vscode.env.machineId,
      KILO_APP_VERSION: this.context.extension.packageJSON.version,
      KILO_VSCODE_VERSION: vscode.version,
      KILOCODE_VERSION: this.context.extension.packageJSON.version,
      KILOCODE_EDITOR_NAME: `${vscode.env.appName} ${vscode.version}`,
      ...(!claudeCompat && { KILO_DISABLE_CLAUDE_CODE: "true" }),
      ...resolveTreeSitterEnv(this.context.extensionPath),
      ...bwrapEnv,
      ...extraEnv,
      KILO_TELEMETRY_HOST_DISABLED: vscode.env.isTelemetryEnabled ? "0" : "1",
      KILO_EXPERIMENTAL_CLAUDE_MIGRATION: claudeMigration,
    })
    delete spawnEnv.KILO_CLI_TOKEN_ISSUER
    return spawnEnv
  }

  private async startServer(): Promise<ServerInstance> {
    const password = crypto.randomBytes(32).toString("hex")
    const runtimeSecrets = [password, Buffer.from(`kilo:${password}`).toString("base64")]
    const cliPath = this.getCliPath()
    console.log("[Kilo New] ServerManager: 📍 CLI path:", cliPath)
    console.log("[Kilo New] ServerManager: 🔐 Generated password (length):", password.length)

    if (!fs.existsSync(cliPath)) {
      throw new Error(
        `CLI binary not found at expected path: ${cliPath}. Please ensure the CLI is built and bundled with the extension.`,
      )
    }

    const stat = fs.statSync(cliPath)
    console.log("[Kilo New] ServerManager: 📄 CLI isFile:", stat.isFile())
    console.log("[Kilo New] ServerManager: 📄 CLI mode (octal):", (stat.mode & 0o777).toString(8))

    const extraEnv = await this.env?.()
    if (this.disposed) {
      throw new Error("ServerManager has been disposed")
    }
    const folders = vscode.workspace.workspaceFolders
    const spawnCwd = resolveServerCwd(folders, this.context.globalStorageUri.fsPath)
    ensureServerCwd(spawnCwd)
    const spawnEnv = this.buildSpawnEnv(password, folders, extraEnv)
    if (this.disposed) {
      throw new Error("ServerManager has been disposed")
    }

    const deferred = Promise.withResolvers<ServerInstance>()
    console.log("[Kilo New] ServerManager: 🎬 Spawning CLI process:", cliPath, ["serve", "--port", "0"])
    const spawnImpl = this.deps.spawn ?? spawn
    const serverProcess = spawnImpl(cliPath, ["serve", "--port", "0"], {
      cwd: spawnCwd,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    this.pendingProcess = serverProcess
    console.log("[Kilo New] ServerManager: 📦 Process spawned with PID:", serverProcess.pid)

    let settled = false
    let output = ""
    const stderrLines: string[] = []
    let stderrBytes = 0

    const finishStartup = (): boolean => {
      if (settled) return false
      settled = true
      this.abortStartup = null
      clearTimeout(startupTimer)
      if (this.pendingProcess === serverProcess) {
        this.pendingProcess = null
      }
      return true
    }

    const pushStderr = (line: string) => {
      if (line === "") return
      stderrLines.push(line)
      stderrBytes += Buffer.byteLength(line, "utf8")
      while (stderrLines.length > MAX_STDERR_LINES || (stderrBytes > MAX_STDERR_BYTES && stderrLines.length > 1)) {
        const dropped = stderrLines.shift()
        if (dropped !== undefined) stderrBytes -= Buffer.byteLength(dropped, "utf8")
      }
    }

    const stderrBuffer = createLineBuffer(MAX_LINE_BYTES, (rawLine) => {
      const clean = redactSecrets(rawLine, runtimeSecrets)
      console.error("[Kilo New] ServerManager: ⚠️ CLI Server stderr:", clean)
      if (!settled) pushStderr(clean)
    })

    const debugStdout = process.env.KILO_DEBUG_CLI_STDOUT === "1"
    const stdoutBuffer = createLineBuffer(MAX_LINE_BYTES, (rawLine) => {
      const clean = redactSecrets(rawLine, runtimeSecrets)
      if (!settled || debugStdout) {
        console.log("[Kilo New] ServerManager: 📥 CLI Server stdout:", clean)
      }
      if (settled) return
      if (this.disposed) {
        if (!finishStartup()) return
        stderrLines.length = 0
        this.terminateProcess(serverProcess)
        deferred.reject(new Error("ServerManager has been disposed"))
        return
      }
      const state = scanServerPort(output, `${clean}\n`, STARTUP_OUTPUT_LIMIT)
      output = state.output
      if (state.port === null) return
      if (!finishStartup()) return
      stderrLines.length = 0
      console.log("[Kilo New] ServerManager: 🎯 Port detected:", state.port)
      const stateDir = this.deps.stateDir ?? resolveKiloStateDir(spawnEnv)
      const written = writeDiscoveryFile(
        stateDir,
        {
          version: 1,
          pid: process.pid,
          childPid: serverProcess.pid,
          port: state.port,
          username: "kilo",
          password,
          directory: spawnCwd,
          startedAt: new Date().toISOString(),
        },
        this.deps.kill,
      )
      if (written) {
        this.discoveryFile = written
        this.discoveryChildPid = serverProcess.pid
      }
      const instance: ServerInstance = { port: state.port, password, process: serverProcess }
      if (serverProcess.exitCode === null && serverProcess.signalCode === null && !this.disposed) {
        this.instance = instance
      }
      deferred.resolve(instance)
    })

    const startupTimer = setTimeout(() => {
      if (!finishStartup()) return
      stderrBuffer.flush()
      console.error(`[Kilo New] ServerManager: ⏰ Server startup timeout (${STARTUP_TIMEOUT_SECONDS}s)`)
      this.terminateProcess(serverProcess)
      const { userMessage, userDetails } = toErrorMessage(
        t("server.startupTimeout", { seconds: STARTUP_TIMEOUT_SECONDS }),
        stderrLines,
        cliPath,
        runtimeSecrets,
      )
      stderrLines.length = 0
      deferred.reject(new ServerStartupError(userMessage, userDetails))
    }, STARTUP_TIMEOUT_SECONDS * 1000)
    startupTimer.unref?.()

    this.abortStartup = () => {
      if (!finishStartup()) return
      stderrLines.length = 0
      deferred.reject(new Error("ServerManager has been disposed"))
    }

    serverProcess.stdout?.on("data", (data: Buffer) => {
      stdoutBuffer.push(data.toString())
    })

    serverProcess.stderr?.on("data", (data: Buffer) => {
      stderrBuffer.push(data.toString())
    })

    serverProcess.on("error", (err: NodeJS.ErrnoException) => {
      console.error("[Kilo New] ServerManager: ❌ Process error:", redactSecrets(err.message, runtimeSecrets))
      if (!finishStartup()) return
      stderrBuffer.flush()
      if (this.disposed) {
        stderrLines.length = 0
        deferred.reject(new Error("ServerManager has been disposed"))
        return
      }
      const code = err.code || err.name || "UNKNOWN"
      const header = t("server.spawnFailed", { code })
      const { userMessage, userDetails } = toErrorMessage(
        header,
        [...buildSpawnErrorLines(err), ...stderrLines],
        cliPath,
        runtimeSecrets,
      )
      stderrLines.length = 0
      deferred.reject(new ServerStartupError(userMessage, userDetails))
    })

    serverProcess.on("exit", (code, signal) => {
      stdoutBuffer.flush()
      stderrBuffer.flush()
      clearTimeout(startupTimer)
      console.warn("[Kilo New] ServerManager: 🛑 Process exited:", { code, signal })
      if (this.pendingProcess === serverProcess) {
        this.pendingProcess = null
      }
      if (this.discoveryChildPid === serverProcess.pid) {
        removeDiscoveryFile(this.discoveryFile, serverProcess.pid)
        this.discoveryFile = null
        this.discoveryChildPid = undefined
      }
      if (this.instance?.process === serverProcess) {
        this.instance = null
        this.onExit?.(code, signal)
      }
      if (!finishStartup()) return
      if (this.disposed) {
        stderrLines.length = 0
        deferred.reject(new Error("ServerManager has been disposed"))
        return
      }
      const msg = signal
        ? t("server.processSignaled", { signal })
        : t("server.processExited", { code: code ?? "unknown" })
      const { userMessage, userDetails } = toErrorMessage(msg, stderrLines, cliPath, runtimeSecrets)
      stderrLines.length = 0
      deferred.reject(new ServerStartupError(userMessage, userDetails))
    })

    return deferred.promise
  }

  private getCliPath(): string {
    // Always use the bundled binary from the extension directory
    const binName = process.platform === "win32" ? "kilo.exe" : "kilo"
    const cliPath = path.join(this.context.extensionPath, "bin", binName)
    console.log("[Kilo New] ServerManager: 📦 Using CLI path:", cliPath)
    return cliPath
  }

  /**
   * Kill a process and its entire process group.
   * On Unix, we send the signal to -pid (negative) to reach the whole group.
   * On Windows, proc.kill() on the child handle is sufficient.
   */
  private killProcess(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
    if (proc.pid === undefined) return
    const kill = this.deps.kill ?? defaultKill
    try {
      if (process.platform !== "win32") {
        // Negative PID targets the entire process group
        kill(-proc.pid, signal)
        return
      }
      proc.kill(signal)
    } catch {
      try {
        proc.kill(signal)
      } catch {
        // Process already gone
      }
    }
  }

  private terminateProcess(proc: ChildProcess): void {
    if (proc.exitCode !== null || proc.signalCode !== null) return
    console.log("[Kilo New] ServerManager: 🔴 Terminating process group, PID:", proc.pid)
    this.killProcess(proc, "SIGTERM")

    // SIGKILL fallback after 5s. Ensures the process tree dies even if SIGTERM is ignored
    // or Instance.disposeAll() hangs past the serve.ts shutdown timeout.
    const timer = setTimeout(() => {
      if (proc.exitCode !== null || proc.signalCode !== null) return
      console.warn("[Kilo New] ServerManager: ⚠️ Process did not exit after SIGTERM, sending SIGKILL")
      this.killProcess(proc, "SIGKILL")
    }, 5000)
    // unref so this timer doesn't prevent the extension host from exiting
    timer.unref?.()
    proc.once("exit", () => clearTimeout(timer))
  }

  private collectLiveProcesses(): ChildProcess[] {
    const procs: ChildProcess[] = []
    if (this.pendingProcess) {
      procs.push(this.pendingProcess)
      this.pendingProcess = null
    }
    if (this.instance) {
      if (!procs.includes(this.instance.process)) {
        procs.push(this.instance.process)
      }
      this.instance = null
    }
    return procs
  }

  dispose(): void {
    this.disposed = true
    removeDiscoveryFile(this.discoveryFile, this.discoveryChildPid)
    this.discoveryFile = null
    this.discoveryChildPid = undefined

    const procs = this.collectLiveProcesses()

    this.abortStartup?.()
    this.abortStartup = null

    for (const proc of procs) {
      this.terminateProcess(proc)
    }
  }

  disposeAsync(timeoutMs = 2000): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    const procs = this.collectLiveProcesses()
    this.disposed = true
    removeDiscoveryFile(this.discoveryFile, this.discoveryChildPid)
    this.discoveryFile = null
    this.discoveryChildPid = undefined
    this.abortStartup?.()
    this.abortStartup = null

    const waiting = procs.map((proc) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
      this.terminateProcess(proc)
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          proc.off("exit", done)
          if (proc.exitCode === null && proc.signalCode === null) {
            this.killProcess(proc, "SIGKILL")
          }
          resolve()
        }, timeoutMs)
        timer.unref?.()
        proc.once("exit", done)
      })
    })
    this.disposePromise = Promise.allSettled(waiting).then(() => undefined)
    return this.disposePromise
  }
}

export class ServerStartupError extends Error {
  readonly userMessage: string
  readonly userDetails: string
  constructor(userMessage: string, userDetails: string) {
    super(userDetails)
    this.name = "ServerStartupError"
    this.userMessage = userMessage
    this.userDetails = userDetails
  }
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, "")
}

/**
 * Translate VS Code's `http.proxy` / `http.noProxy` / `http.proxySupport`
 * settings into the standard proxy env vars, so the spawned CLI honors the
 * user's proxy configuration. Returns an empty object when no override is
 * needed, so callers can spread unconditionally.
 *
 * `http.proxySupport: "off"` is VS Code's opt-in way to disable proxy support
 * entirely; when set, we explicitly clear the env vars so ambient shell
 * HTTP_PROXY/http_proxy doesn't leak into the spawned child.
 */
export function buildProxyEnv(): Record<string, string> {
  const httpConfig = vscode.workspace.getConfiguration("http")
  const proxyInfo = httpConfig.inspect<string>("proxy")
  const noProxyInfo = httpConfig.inspect<string[]>("noProxy")
  const proxySupport = httpConfig.get<string>("proxySupport")

  if (proxySupport === "off") {
    return { HTTP_PROXY: "", HTTPS_PROXY: "", NO_PROXY: "", http_proxy: "", https_proxy: "", no_proxy: "" }
  }

  const proxy = httpConfig.get<unknown>("proxy")
  const noProxy = httpConfig.get<string[]>("noProxy")
  const proxySet =
    proxyInfo !== undefined &&
    [
      proxyInfo.globalValue,
      proxyInfo.workspaceValue,
      proxyInfo.workspaceFolderValue,
      proxyInfo.globalLanguageValue,
      proxyInfo.workspaceLanguageValue,
      proxyInfo.workspaceFolderLanguageValue,
    ].some((value) => value !== undefined)
  const noProxySet =
    noProxyInfo !== undefined &&
    [
      noProxyInfo.globalValue,
      noProxyInfo.workspaceValue,
      noProxyInfo.workspaceFolderValue,
      noProxyInfo.globalLanguageValue,
      noProxyInfo.workspaceLanguageValue,
      noProxyInfo.workspaceFolderLanguageValue,
    ].some((value) => value !== undefined)
  const env: Record<string, string> = {}
  if (typeof proxy === "string" && proxy.trim() !== "") {
    env.HTTP_PROXY = proxy
    env.HTTPS_PROXY = proxy
    env.http_proxy = proxy
    env.https_proxy = proxy
  }
  if (proxySet && typeof proxy === "string" && proxy.trim() === "") {
    env.HTTP_PROXY = ""
    env.HTTPS_PROXY = ""
    env.http_proxy = ""
    env.https_proxy = ""
  }
  if (Array.isArray(noProxy) && noProxy.length > 0) {
    env.NO_PROXY = noProxy.join(",")
    env.no_proxy = noProxy.join(",")
  }
  if (noProxySet && Array.isArray(noProxy) && noProxy.length === 0) {
    env.NO_PROXY = ""
    env.no_proxy = ""
  }
  return env
}

const SANDBOX_FAILURE_PATTERN =
  /(?:bwrap|bubblewrap)[^\n]*(?:failed|error|operation not permitted|permission denied|setting up uid map|cannot|unable|exited)|setting up uid map|unprivileged[_ ]userns|CLONE_NEWUSER|No usable sandbox|user namespaces[^\n]*disabled|Operation not permitted[^\n]*(?:namespace|sandbox)/i

function diagnosticHint(detailsText: string, cliPath?: string): { summary?: string; hint?: string } {
  if (SANDBOX_FAILURE_PATTERN.test(detailsText)) {
    return {
      summary: "Container sandbox unavailable",
      hint: 'Hint: Unprivileged containers often disallow Linux user namespaces for bubblewrap. Disable sandboxing in ~/.config/kilo/kilo.jsonc ("sandbox": { "enabled": false }), set KILO_BWRAP_PATH, or run the container with user namespaces enabled.',
    }
  }
  const lib = detailsText.match(/error while loading shared libraries:\s*([^\s:]+)/i)?.[1]
  if (lib) {
    return {
      summary: `Missing system library (${lib})`,
      hint: `Hint: Install the container system package providing ${lib} and retry.`,
    }
  }
  if (/Code:\s*EACCES|\bEACCES\b|spawn[^\n]*Permission denied/i.test(detailsText)) {
    return {
      summary: `CLI binary is not executable${cliPath ? ` (${cliPath})` : ""}`,
      hint: cliPath
        ? `Hint: Verify executable permissions (chmod +x "${cliPath}") and ensure the extension directory is not mounted noexec.`
        : "Hint: Verify executable permissions on the bundled CLI binary and ensure the directory is not mounted noexec.",
    }
  }
  if (
    /Code:\s*ENOENT|\bspawn\b[^\n]*\bENOENT\b|No such file or directory[^\n]*(?:ld-linux|dynamic linker)/i.test(
      detailsText,
    )
  ) {
    return {
      summary: `CLI binary or dynamic loader not found${cliPath ? ` (${cliPath})` : ""}`,
      hint: "Hint: Reinstall the Kilo Code extension VSIX or rebuild the bundled CLI binary for this platform.",
    }
  }
  if (/\bEADDRINUSE\b|address already in use/i.test(detailsText)) {
    return {
      summary: "Local CLI server port already in use",
      hint: "Hint: Retry the connection so `kilo serve --port 0` can allocate a new ephemeral port.",
    }
  }
  return {}
}

export function toErrorMessage(
  error: string,
  stderrLines: string[],
  cliPath?: string,
  secrets: readonly string[] = [],
): {
  userMessage: string
  userDetails: string
  error: string
} {
  const sanitizedError = stripAnsi(redactSecrets(error, secrets))
  const sanitizedStderr = stderrLines
    .flatMap((line) => line.split(/\r?\n/))
    .map((line) => stripAnsi(redactSecrets(line, secrets)))

  const detailLines = [
    ...(cliPath && cliPath.trim() !== "" ? [`CLI path: ${cliPath}`] : []),
    sanitizedError,
    ...sanitizedStderr,
  ]
  const rawDetails = detailLines.join("\n").trim()
  const hintInfo = diagnosticHint(rawDetails, cliPath)

  const errorLine = sanitizedStderr.find((line) => /Error:\s+/.test(line))
  const defaultMessage = errorLine
    ? errorLine.match(/Error:\s+(.+)/)![1].trim()
    : ([...sanitizedStderr].reverse().find((line) => line.trim() !== "") ?? sanitizedError).trim()

  const userMessage = hintInfo.summary
    ? defaultMessage && !defaultMessage.includes(hintInfo.summary)
      ? `${hintInfo.summary}: ${defaultMessage}`
      : hintInfo.summary
    : defaultMessage
  const detailsText = hintInfo.hint ? `${rawDetails}\n${hintInfo.hint}` : rawDetails

  return {
    userMessage,
    userDetails: detailsText,
    error: sanitizedError,
  }
}
