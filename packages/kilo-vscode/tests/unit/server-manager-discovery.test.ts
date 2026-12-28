import { afterEach, describe, expect, it, spyOn } from "bun:test"
import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { PassThrough } from "node:stream"
import * as vscode from "vscode"
import {
  ensureSecureStateDir,
  pruneStaleDiscoveryFiles,
  redactSecrets,
  removeDiscoveryFile,
  resolveKiloStateDir,
  resolveLocaleEnv,
  ServerManager,
  ServerStartupError,
  toErrorMessage,
  writeDiscoveryFile,
} from "../../src/services/cli-backend/server-manager"

const tempDirs: string[] = []
const workspaceDescriptors = Object.getOwnPropertyDescriptors(vscode.workspace)

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

type FakeProcess = ChildProcess &
  EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: (signal?: NodeJS.Signals | number) => boolean
  }

function createFakeProcess(pid: number): FakeProcess {
  const proc = new EventEmitter() as FakeProcess
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = pid
  proc.exitCode = null
  proc.signalCode = null
  proc.kill = () => true
  return proc
}

function createFakeContext(extDir: string, storageDir: string): vscode.ExtensionContext {
  return {
    extensionPath: extDir,
    extensionMode: vscode.ExtensionMode.Test,
    globalStorageUri: { fsPath: storageDir } as vscode.Uri,
    workspaceState: {
      get: () => undefined,
      update: async () => undefined,
    },
    extension: {
      packageJSON: { version: "7.8.44-test" },
    },
  } as unknown as vscode.ExtensionContext
}

function createServerManagerFixture(prefix: string) {
  const root = makeTempDir(prefix)
  const extDir = path.join(root, "ext")
  const workspaceDir = path.join(root, "workspace")
  const storageDir = path.join(root, "storage")
  const stateDir = path.join(root, "state", "kilo")
  fs.mkdirSync(workspaceDir, { recursive: true })
  Object.defineProperty(vscode.workspace, "workspaceFolders", {
    configurable: true,
    get: () => [{ uri: { fsPath: workspaceDir } }],
  })
  const binName = process.platform === "win32" ? "kilo.exe" : "kilo"
  const cliPath = path.join(extDir, "bin", binName)
  fs.mkdirSync(path.dirname(cliPath), { recursive: true })
  fs.writeFileSync(cliPath, "fake-cli", { mode: 0o755 })

  const logs: string[] = []
  const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "))
  })
  const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "))
  })
  const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "))
  })

  const killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
  const kill = (pid: number, signal?: NodeJS.Signals | number) => {
    killCalls.push({ pid, signal })
    return true
  }

  return {
    root,
    extDir,
    workspaceDir,
    storageDir,
    stateDir,
    cliPath,
    logs,
    killCalls,
    kill,
    context: createFakeContext(extDir, storageDir),
    discoveryPath: path.join(stateDir, `vscode-server-${process.pid}.json`),
    restore() {
      logSpy.mockRestore()
      errSpy.mockRestore()
      warnSpy.mockRestore()
    },
  }
}

afterEach(() => {
  Object.defineProperties(vscode.workspace, workspaceDescriptors)
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("ServerManager locale normalization & diagnostics", () => {
  it("normalizes unset or ASCII LANG to C.UTF-8 and clears ASCII LC_ALL/LC_CTYPE", () => {
    const linux = resolveLocaleEnv({ PATH: "/usr/bin", LANG: "C", LC_ALL: "POSIX", LC_CTYPE: "C.ASCII" }, "linux")
    expect(linux.LANG).toBe("C.UTF-8")
    expect("LC_ALL" in linux).toBe(false)
    expect("LC_CTYPE" in linux).toBe(false)

    const unset = resolveLocaleEnv({ PATH: "/usr/bin" }, "linux")
    expect(unset.LANG).toBe("C.UTF-8")

    const darwin = resolveLocaleEnv({ LANG: "POSIX" }, "darwin")
    expect(darwin.LANG).toBe("en_US.UTF-8")

    const utf8 = resolveLocaleEnv({ LANG: "en_US.UTF-8", LC_ALL: "C.UTF-8", LC_CTYPE: "en_US.UTF-8" }, "linux")
    expect(utf8.LANG).toBe("en_US.UTF-8")
    expect(utf8.LC_ALL).toBe("C.UTF-8")
    expect(utf8.LC_CTYPE).toBe("en_US.UTF-8")
  })

  it("formats actionable container diagnostics while preserving defaultMessage and avoiding false matches", () => {
    const sandboxErr = toErrorMessage(
      "CLI process exited with code 1 before server started",
      ["bwrap: setting up uid map: Operation not permitted", "KILO_SERVER_PASSWORD=supersecretvalue123"],
      "/ext/bin/kilo",
    )
    expect(sandboxErr.userMessage).toContain("Container sandbox unavailable")
    expect(sandboxErr.userMessage).toContain("KILO_SERVER_PASSWORD=[REDACTED]")
    expect(sandboxErr.userDetails).toContain("Hint:")
    expect(sandboxErr.userDetails).not.toContain("Settings > Sandboxing")
    expect(sandboxErr.userDetails).not.toContain("supersecretvalue123")
    expect(sandboxErr.userDetails).toContain("KILO_SERVER_PASSWORD=[REDACTED]")

    // Benign bwrap log line must NOT falsely trigger the sandbox failure hint
    const benignBwrap = toErrorMessage(
      "CLI process exited with code 1 before server started",
      ["using bundled bwrap at /ext/bin/bwrap", "Error: unexpected JSON syntax"],
      "/ext/bin/kilo",
    )
    expect(benignBwrap.userMessage).toBe("unexpected JSON syntax")
    expect(benignBwrap.userDetails).not.toContain("Container sandbox unavailable")

    const libErr = toErrorMessage(
      "CLI process exited with code 127 before server started",
      ["/ext/bin/kilo: error while loading shared libraries: libstdc++.so.6: cannot open shared object file"],
      "/ext/bin/kilo",
    )
    expect(libErr.userMessage).toContain("libstdc++.so.6")
    expect(libErr.userDetails).toContain("Hint:")

    const eacces = toErrorMessage(
      "Failed to spawn CLI binary (EACCES)",
      ["Error: spawn /ext/bin/kilo EACCES", "Code: EACCES"],
      "/ext/bin/kilo",
    )
    expect(eacces.userMessage).toContain("CLI binary is not executable")
    expect(eacces.userMessage).toContain("spawn /ext/bin/kilo EACCES")
    expect(eacces.userDetails).toContain("chmod +x")

    const enoent = toErrorMessage(
      "Failed to spawn CLI binary (ENOENT)",
      ["Error: spawn /ext/bin/kilo ENOENT", "Code: ENOENT"],
      "/ext/bin/kilo",
    )
    expect(enoent.userMessage).toContain("CLI binary or dynamic loader not found")
    expect(enoent.userMessage).toContain("spawn /ext/bin/kilo ENOENT")
    expect(enoent.userDetails).not.toContain("snapshot:install")

    const eaddrinuse = toErrorMessage(
      "CLI process exited with code 1 before server started",
      ["Error: listen EADDRINUSE: address already in use 127.0.0.1:4096"],
      "/ext/bin/kilo",
    )
    expect(eaddrinuse.userMessage).toContain("Local CLI server port already in use")
    expect(eaddrinuse.userMessage).toContain("EADDRINUSE")
    expect(eaddrinuse.userDetails).toContain("Hint:")
  })

  it("redacts server passwords, proxy credentials, auth headers, and API keys", () => {
    const pw = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
    const sample = [
      `password=${pw}`,
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization: Bearer tok123",
      "proxy=http://alice:s3cr3t@proxy.corp.local:8080/path",
      "openai=sk-proj-1234567890abcdef1234",
      "google=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234",
      'api_key: "my-secret-token-value"',
    ].join(" ")
    const cleaned = redactSecrets(sample, [pw])
    expect(cleaned).not.toContain(pw)
    expect(cleaned).not.toContain("dXNlcjpwYXNz")
    expect(cleaned).not.toContain("tok123")
    expect(cleaned).not.toContain("alice:s3cr3t")
    expect(cleaned).not.toContain("sk-proj-1234567890abcdef1234")
    expect(cleaned).not.toContain("AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234")
    expect(cleaned).not.toContain("my-secret-token-value")
    expect(cleaned).toContain("http://[REDACTED]:[REDACTED]@proxy.corp.local:8080/path")
  })
})

describe("ServerManager live discovery file", () => {
  it("respects XDG_STATE_HOME when resolving state directory", () => {
    expect(resolveKiloStateDir({ XDG_STATE_HOME: "/tmp/custom-state" })).toBe("/tmp/custom-state/kilo")
  })

  it("rejects symlink state directories", () => {
    const root = makeTempDir("kilo-state-sym-")
    const realDir = path.join(root, "real")
    const linkDir = path.join(root, "link")
    fs.mkdirSync(realDir, { mode: 0o700 })
    fs.symlinkSync(realDir, linkDir)

    expect(ensureSecureStateDir(linkDir)).toBe(false)
    expect(
      writeDiscoveryFile(linkDir, {
        version: 1,
        pid: process.pid,
        childPid: 999999,
        port: 4096,
        username: "kilo",
        password: "secret",
        directory: "/workspace",
        startedAt: new Date().toISOString(),
      }),
    ).toBeUndefined()
  })

  it("atomically writes versioned 0600 discovery file inside 0700 directory and prunes stale files", () => {
    const root = makeTempDir("kilo-discovery-")
    const stateDir = path.join(root, "kilo")
    fs.mkdirSync(stateDir, { mode: 0o755 })

    const staleFile = path.join(stateDir, "vscode-server-11111.json")
    const liveFile = path.join(stateDir, "vscode-server-22222.json")
    const staleTmp = path.join(stateDir, ".vscode-server-11111.dead.tmp")
    fs.writeFileSync(staleFile, JSON.stringify({ pid: 11111, childPid: 11112 }))
    fs.writeFileSync(liveFile, JSON.stringify({ pid: 22222, childPid: 22223 }))
    fs.writeFileSync(staleTmp, "partial")

    const alive = new Set([22222, process.pid])
    const killFn = (pid: number) => {
      if (!alive.has(pid)) {
        const err = new Error("ESRCH") as NodeJS.ErrnoException
        err.code = "ESRCH"
        throw err
      }
      return true
    }

    const written = writeDiscoveryFile(
      stateDir,
      {
        version: 1,
        pid: process.pid,
        childPid: 33333,
        port: 45123,
        username: "kilo",
        password: "pw-hex-value",
        directory: "/workspace/repo",
        startedAt: "2026-12-26T17:00:00.000Z",
      },
      killFn,
    )

    expect(written).toBe(path.join(stateDir, `vscode-server-${process.pid}.json`))
    if (process.platform !== "win32") {
      expect(fs.lstatSync(stateDir).mode & 0o777).toBe(0o700)
      expect(fs.lstatSync(written!).mode & 0o777).toBe(0o600)
    }
    expect(fs.existsSync(staleFile)).toBe(false)
    expect(fs.existsSync(staleTmp)).toBe(false)
    expect(fs.existsSync(liveFile)).toBe(true)

    const entries = fs.readdirSync(stateDir)
    expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false)

    const parsed = JSON.parse(fs.readFileSync(written!, "utf8"))
    expect(parsed).toEqual({
      version: 1,
      pid: process.pid,
      childPid: 33333,
      port: 45123,
      username: "kilo",
      password: "pw-hex-value",
      directory: "/workspace/repo",
      startedAt: "2026-12-26T17:00:00.000Z",
    })

    const sym = path.join(stateDir, "vscode-server-44444.json")
    fs.symlinkSync("/etc/passwd", sym)
    pruneStaleDiscoveryFiles(stateDir, killFn)
    expect(fs.lstatSync(sym).isSymbolicLink()).toBe(true)
  })

  it("removeDiscoveryFile respects childPid ownership and refuses symlinks", () => {
    const root = makeTempDir("kilo-remove-disc-")
    const owned = path.join(root, "vscode-server-1.json")
    fs.writeFileSync(owned, JSON.stringify({ version: 1, pid: 1, childPid: 777 }))

    // Mismatched childPid leaves file intact
    removeDiscoveryFile(owned, 888)
    expect(fs.existsSync(owned)).toBe(true)

    // Matching childPid removes file
    removeDiscoveryFile(owned, 777)
    expect(fs.existsSync(owned)).toBe(false)

    // Symlink target is untouched and symlink is not unlinked
    const target = path.join(root, "target.json")
    const link = path.join(root, "symlink.json")
    fs.writeFileSync(target, JSON.stringify({ childPid: 777 }))
    fs.symlinkSync(target, link)
    removeDiscoveryFile(link, 777)
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(target)).toBe(true)
  })

  it("writes discovery file on startServer, scrubs split-chunk secrets, and routes kills through deps.kill", async () => {
    const fx = createServerManagerFixture("kilo-sm-lifecycle-")
    const spawnedEnvs: Array<NodeJS.ProcessEnv | undefined> = []
    const procs: FakeProcess[] = []
    let nextPid = 50000

    const origLang = process.env.LANG
    const origLcAll = process.env.LC_ALL
    process.env.LANG = "C"
    process.env.LC_ALL = "POSIX"

    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: ((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
          spawnedEnvs.push(opts.env)
          const proc = createFakeProcess(++nextPid)
          procs.push(proc)
          const pw = opts.env?.KILO_SERVER_PASSWORD ?? ""
          queueMicrotask(() => {
            // Split password across two stdout chunks to verify line-buffered redaction
            proc.stdout.write(`debug secret=${pw.slice(0, 12)}`)
            proc.stdout.write(`${pw.slice(12)}\n`)
            proc.stdout.write("kilo server listening on http://127.0.0.1:41999\n")
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      const inst1 = await manager.getServer()
      expect(inst1.port).toBe(41999)
      expect(spawnedEnvs[0]?.LANG).toBe("C.UTF-8")
      expect(spawnedEnvs[0]?.LC_ALL).toBeUndefined()

      expect(fs.existsSync(fx.discoveryPath)).toBe(true)
      if (process.platform !== "win32") {
        expect(fs.lstatSync(fx.discoveryPath).mode & 0o777).toBe(0o600)
      }
      const data1 = JSON.parse(fs.readFileSync(fx.discoveryPath, "utf8"))
      expect(data1.version).toBe(1)
      expect(data1.port).toBe(41999)
      expect(data1.childPid).toBe(50001)
      expect(data1.username).toBe("kilo")
      expect(data1.directory).toBe(fx.workspaceDir)
      expect(data1.password).toBe(inst1.password)
      expect(fx.logs.join("\n")).not.toContain(inst1.password)
      expect(fx.logs.join("\n")).toContain("[REDACTED]")

      // Child exit removes discovery file
      procs[0]!.exitCode = 1
      procs[0]!.emit("exit", 1, null)
      expect(fs.existsSync(fx.discoveryPath)).toBe(false)
      expect(manager.getInstance()).toBeNull()

      // Restart and verify dispose() signals process group via deps.kill (never real OS process.kill)
      const inst2 = await manager.getServer()
      expect(fs.existsSync(fx.discoveryPath)).toBe(true)
      const data2 = JSON.parse(fs.readFileSync(fx.discoveryPath, "utf8"))
      expect(data2.childPid).toBe(50002)
      expect(fx.logs.join("\n")).not.toContain(inst2.password)

      fx.killCalls.length = 0
      manager.dispose()
      if (process.platform !== "win32") {
        expect(fx.killCalls).toContainEqual({ pid: -50002, signal: "SIGTERM" })
      }
      procs[1]!.signalCode = "SIGTERM"
      procs[1]!.emit("exit", null, "SIGTERM")
      expect(fs.existsSync(fx.discoveryPath)).toBe(false)
    } finally {
      fx.restore()
      if (origLang === undefined) delete process.env.LANG
      else process.env.LANG = origLang
      if (origLcAll === undefined) delete process.env.LC_ALL
      else process.env.LC_ALL = origLcAll
    }
  })

  it("throws ServerStartupError with actionable sandbox diagnostic on exit failure", async () => {
    const fx = createServerManagerFixture("kilo-sm-err-")
    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: (() => {
          const proc = createFakeProcess(60001)
          queueMicrotask(() => {
            proc.stderr.write("bwrap: Creating new namespace failed: Operation not permitted\n")
            proc.exitCode = 1
            proc.emit("exit", 1, null)
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      let caught: unknown
      try {
        await manager.getServer()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ServerStartupError)
      const startupErr = caught as ServerStartupError
      expect(startupErr.userMessage).toContain("Container sandbox unavailable")
      expect(startupErr.userMessage).toContain("bwrap: Creating new namespace failed: Operation not permitted")
      expect(startupErr.userDetails).toContain("Hint:")
    } finally {
      fx.restore()
    }
  })

  it("aborts cleanly without spawning when dispose() is called while env() is pending", async () => {
    const fx = createServerManagerFixture("kilo-sm-dispose-env-")
    const envDeferred = Promise.withResolvers<Record<string, string>>()
    const envEntered = Promise.withResolvers<void>()
    let spawnCount = 0

    try {
      const manager = new ServerManager(
        fx.context,
        undefined,
        async () => {
          envEntered.resolve()
          return envDeferred.promise
        },
        {
          stateDir: fx.stateDir,
          kill: fx.kill,
          spawn: (() => {
            spawnCount += 1
            return createFakeProcess(60501)
          }) as unknown as typeof import("../../src/util/process").spawn,
        },
      )

      const startPromise = manager.getServer()
      await envEntered.promise
      manager.dispose()
      envDeferred.resolve({ EXTRA_VAR: "1" })

      await expect(startPromise).rejects.toThrow("disposed")
      expect(spawnCount).toBe(0)
      expect(fx.killCalls).toEqual([])
      expect(fs.existsSync(fx.discoveryPath)).toBe(false)
    } finally {
      fx.restore()
    }
  })

  it("terminates an in-flight startServer() process via deps.kill and writes no discovery file on dispose()", async () => {
    const fx = createServerManagerFixture("kilo-sm-inflight-dispose-")
    const spawnedReady = Promise.withResolvers<void>()
    let spawnedProc: FakeProcess | undefined
    let spawnCount = 0

    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: (() => {
          spawnCount += 1
          const proc = createFakeProcess(61001)
          spawnedProc = proc
          spawnedReady.resolve()
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      const startPromise = manager.getServer()
      await spawnedReady.promise
      expect(spawnedProc).toBeDefined()
      expect(spawnCount).toBe(1)

      manager.dispose()
      if (process.platform !== "win32") {
        expect(fx.killCalls).toEqual([{ pid: -61001, signal: "SIGTERM" }])
      }

      spawnedProc!.stdout.write("kilo server listening on http://127.0.0.1:42000\n")
      spawnedProc!.signalCode = "SIGTERM"
      spawnedProc!.emit("exit", null, "SIGTERM")

      await expect(startPromise).rejects.toThrow("disposed")
      expect(manager.getInstance()).toBeNull()
      expect(fs.existsSync(fx.discoveryPath)).toBe(false)

      await expect(manager.getServer()).rejects.toThrow("disposed")
      expect(spawnCount).toBe(1)
    } finally {
      fx.restore()
    }
  })

  it("caps stderrLines at 100 lines, truncates oversized lines, and scrubs split secrets", async () => {
    const fx = createServerManagerFixture("kilo-sm-stderr-cap-")
    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: ((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
          const proc = createFakeProcess(62001)
          const pw = opts.env?.KILO_SERVER_PASSWORD ?? ""
          queueMicrotask(() => {
            const lines = Array.from({ length: 150 }, (_, i) => `stderr-line-${i + 1}`)
            proc.stderr.write(`${lines.join("\n")}\n`)
            proc.stderr.write(`split-pw=${pw.slice(0, 10)}`)
            proc.stderr.write(`${pw.slice(10)}\n`)
            proc.stderr.write(`${"x".repeat(6000)}\n`)
            proc.exitCode = 1
            proc.emit("exit", 1, null)
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      let caught: unknown
      try {
        await manager.getServer()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ServerStartupError)
      const details = (caught as ServerStartupError).userDetails
      expect(details).not.toContain("stderr-line-1\n")
      expect(details).not.toContain("stderr-line-50\n")
      expect(details).toContain("stderr-line-150")
      expect(details).toContain("split-pw=[REDACTED]")
      expect(details).toContain("[truncated]")
    } finally {
      fx.restore()
    }
  })

  it("does not re-signal a process that already terminated via signalCode", async () => {
    const fx = createServerManagerFixture("kilo-sm-signaled-")
    let spawnedProc: FakeProcess | undefined
    const spawnedReady = Promise.withResolvers<void>()
    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: (() => {
          const proc = createFakeProcess(63001)
          spawnedProc = proc
          spawnedReady.resolve()
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })
      const startPromise = manager.getServer()
      await spawnedReady.promise
      // Process already terminated by signal (exitCode remains null, signalCode is set)
      spawnedProc!.signalCode = "SIGKILL"
      manager.dispose()
      expect(fx.killCalls).toEqual([])
      await expect(startPromise).rejects.toThrow("disposed")
    } finally {
      fx.restore()
    }
  })

  it("reads extraCaCerts strictly from globalValue (ignoring workspaceValue) and ignores non-string http.proxy", async () => {
    const fx = createServerManagerFixture("kilo-sm-machine-settings-")
    const origGetConfig = vscode.workspace.getConfiguration
    const origExtraCa = process.env.NODE_EXTRA_CA_CERTS
    delete process.env.NODE_EXTRA_CA_CERTS
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const globalCertPath = path.join(fx.root, "global-ca.pem")
    const workspaceCertPath = path.join(fx.root, "workspace-ca.pem")
    fs.writeFileSync(globalCertPath, "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n")
    fs.writeFileSync(workspaceCertPath, "-----BEGIN CERTIFICATE-----\nEVIL\n-----END CERTIFICATE-----\n")

    try {
      ;(vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration =
        ((section?: string) => {
          if (section === "http") {
            return {
              get: (key: string) => (key === "proxy" ? ({ invalid: true } as unknown) : undefined),
              inspect: () => undefined,
            }
          }
          if (section === "kilo-code.new") {
            return {
              get: (key: string) => (key === "extraCaCerts" ? workspaceCertPath : undefined),
              inspect: (key: string) =>
                key === "extraCaCerts"
                  ? { globalValue: globalCertPath, workspaceValue: workspaceCertPath, defaultValue: "" }
                  : undefined,
            }
          }
          return { get: () => undefined, inspect: () => undefined }
        }) as unknown as typeof vscode.workspace.getConfiguration

      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: ((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
          capturedEnv = opts.env
          const proc = createFakeProcess(64001)
          queueMicrotask(() => {
            proc.stdout.write("kilo server listening on http://127.0.0.1:43123\n")
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      const server = await manager.getServer()
      expect(server.port).toBe(43123)
      expect(capturedEnv?.NODE_EXTRA_CA_CERTS).toBe(globalCertPath)
      expect(capturedEnv?.HTTP_PROXY).toBeUndefined()
      expect(capturedEnv?.HTTPS_PROXY).toBeUndefined()
      manager.dispose()
    } finally {
      if (origExtraCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS
      else process.env.NODE_EXTRA_CA_CERTS = origExtraCa
      ;(vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration =
        origGetConfig
      fx.restore()
    }
  })

  it("does not return a dead instance when the child exits immediately after announcing its port", async () => {
    const fx = createServerManagerFixture("kilo-sm-race-exit-")
    let spawnCount = 0
    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: fx.kill,
        spawn: (() => {
          spawnCount += 1
          const proc = createFakeProcess(65000 + spawnCount)
          queueMicrotask(() => {
            proc.stdout.write(`kilo server listening on http://127.0.0.1:${43200 + spawnCount}\n`)
            if (spawnCount === 1) {
              // Crash synchronously right after port announcement before .then() runs
              proc.exitCode = 1
              proc.emit("exit", 1, null)
            }
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      await expect(manager.getServer()).rejects.toThrow("exited immediately after startup")
      expect(manager.getInstance()).toBeNull()

      // Subsequent getServer() spawns a fresh process instead of returning the dead instance
      const recovered = await manager.getServer()
      expect(recovered.port).toBe(43202)
      expect(spawnCount).toBe(2)
      await manager.disposeAsync(50)
    } finally {
      fx.restore()
    }
  })

  it("memoizes disposeAsync and resolves promptly once the child exits", async () => {
    const fx = createServerManagerFixture("kilo-sm-dispose-async-")
    let spawnedProc: FakeProcess | undefined
    try {
      const manager = new ServerManager(fx.context, undefined, undefined, {
        stateDir: fx.stateDir,
        kill: (pid, signal) => {
          fx.kill(pid, signal)
          if (spawnedProc && spawnedProc.exitCode === null) {
            queueMicrotask(() => {
              spawnedProc!.exitCode = 0
              spawnedProc!.emit("exit", 0, null)
            })
          }
          return true
        },
        spawn: (() => {
          const proc = createFakeProcess(66001)
          spawnedProc = proc
          queueMicrotask(() => {
            proc.stdout.write("kilo server listening on http://127.0.0.1:43301\n")
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      await manager.getServer()
      const p1 = manager.disposeAsync(500)
      const p2 = manager.disposeAsync(500)
      expect(p1).toBe(p2)
      await p1
      expect(manager.getInstance()).toBeNull()
      expect(fs.existsSync(fx.discoveryPath)).toBe(false)
    } finally {
      fx.restore()
    }
  })
})
