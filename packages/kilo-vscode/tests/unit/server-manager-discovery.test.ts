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

function createFakeProcess(pid: number) {
  const proc = new EventEmitter() as ChildProcess & EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    pid: number
    exitCode: number | null
    kill: (signal?: NodeJS.Signals | number) => boolean
  }
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.pid = pid
  proc.exitCode = null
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

    const utf8 = resolveLocaleEnv(
      { LANG: "en_US.UTF-8", LC_ALL: "C.UTF-8", LC_CTYPE: "en_US.UTF-8" },
      "linux",
    )
    expect(utf8.LANG).toBe("en_US.UTF-8")
    expect(utf8.LC_ALL).toBe("C.UTF-8")
    expect(utf8.LC_CTYPE).toBe("en_US.UTF-8")
  })

  it("formats actionable container sandbox and missing-library errors while redacting secrets", () => {
    const sandboxErr = toErrorMessage(
      "CLI process exited with code 1 before server started",
      ["bwrap: setting up uid map: Operation not permitted", "KILO_SERVER_PASSWORD=supersecretvalue123"],
      "/ext/bin/kilo",
    )
    expect(sandboxErr.userMessage).toContain("Container sandbox unavailable")
    expect(sandboxErr.userDetails).toContain("Hint:")
    expect(sandboxErr.userDetails).not.toContain("supersecretvalue123")
    expect(sandboxErr.userDetails).toContain("KILO_SERVER_PASSWORD=[REDACTED]")

    const libErr = toErrorMessage(
      "CLI process exited with code 127 before server started",
      ["/ext/bin/kilo: error while loading shared libraries: libstdc++.so.6: cannot open shared object file"],
      "/ext/bin/kilo",
    )
    expect(libErr.userMessage).toContain("libstdc++.so.6")
    expect(libErr.userDetails).toContain("Hint:")

    expect(redactSecrets("Authorization: Basic dXNlcjpwYXNz Authorization: Bearer tok123")).toBe(
      "Authorization: Basic [REDACTED] Authorization: Bearer [REDACTED]",
    )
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

  it("atomically writes 0600 discovery file inside 0700 directory and prunes stale files", () => {
    const root = makeTempDir("kilo-discovery-")
    const stateDir = path.join(root, "kilo")
    fs.mkdirSync(stateDir, { mode: 0o755 })

    // Stale dead discovery file + live discovery file + dead tmp file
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
    expect(fs.lstatSync(stateDir).mode & 0o777).toBe(0o700)
    expect(fs.lstatSync(written!).mode & 0o777).toBe(0o600)
    expect(fs.existsSync(staleFile)).toBe(false)
    expect(fs.existsSync(staleTmp)).toBe(false)
    expect(fs.existsSync(liveFile)).toBe(true)

    const entries = fs.readdirSync(stateDir)
    expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false)

    const parsed = JSON.parse(fs.readFileSync(written!, "utf8"))
    expect(parsed).toEqual({
      pid: process.pid,
      childPid: 33333,
      port: 45123,
      username: "kilo",
      password: "pw-hex-value",
      directory: "/workspace/repo",
      startedAt: "2026-12-26T17:00:00.000Z",
    })

    // Prune ignores symlinks
    const sym = path.join(stateDir, "vscode-server-44444.json")
    fs.symlinkSync("/etc/passwd", sym)
    pruneStaleDiscoveryFiles(stateDir, killFn)
    expect(fs.lstatSync(sym).isSymbolicLink()).toBe(true)
  })

  it("writes discovery file on startServer, never logs password, and removes file on exit and dispose", async () => {
    const root = makeTempDir("kilo-sm-lifecycle-")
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

    const spawnedEnvs: Array<NodeJS.ProcessEnv | undefined> = []
    const procs: ReturnType<typeof createFakeProcess>[] = []
    let nextPid = 50000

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

    const origLang = process.env.LANG
    const origLcAll = process.env.LC_ALL
    process.env.LANG = "C"
    process.env.LC_ALL = "POSIX"

    try {
      const manager = new ServerManager(createFakeContext(extDir, storageDir), undefined, undefined, {
        stateDir,
        kill: () => true,
        spawn: ((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
          spawnedEnvs.push(opts.env)
          const proc = createFakeProcess(++nextPid)
          procs.push(proc)
          queueMicrotask(() => {
            proc.stdout.write("kilo server listening on http://127.0.0.1:41999\n")
          })
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      // 1. Start and verify discovery file + locale + zero password logging
      const inst1 = await manager.getServer()
      expect(inst1.port).toBe(41999)
      expect(spawnedEnvs[0]?.LANG).toBe("C.UTF-8")
      expect(spawnedEnvs[0]?.LC_ALL).toBeUndefined()

      const discoveryPath = path.join(stateDir, `vscode-server-${process.pid}.json`)
      expect(fs.existsSync(discoveryPath)).toBe(true)
      expect(fs.lstatSync(discoveryPath).mode & 0o777).toBe(0o600)
      const data1 = JSON.parse(fs.readFileSync(discoveryPath, "utf8"))
      expect(data1.port).toBe(41999)
      expect(data1.childPid).toBe(50001)
      expect(data1.username).toBe("kilo")
      expect(data1.directory).toBe(workspaceDir)
      expect(data1.password).toBe(inst1.password)
      expect(logs.join("\n")).not.toContain(inst1.password)

      // 2. Child process exit removes discovery file
      procs[0]!.exitCode = 1
      procs[0]!.emit("exit", 1, null)
      expect(fs.existsSync(discoveryPath)).toBe(false)
      expect(manager.getInstance()).toBeNull()

      // 3. Restart and verify dispose() removes discovery file
      const inst2 = await manager.getServer()
      expect(fs.existsSync(discoveryPath)).toBe(true)
      const data2 = JSON.parse(fs.readFileSync(discoveryPath, "utf8"))
      expect(data2.childPid).toBe(50002)
      expect(logs.join("\n")).not.toContain(inst2.password)

      manager.dispose()
      procs[1]!.exitCode = 0
      procs[1]!.emit("exit", 0, "SIGTERM")
      expect(fs.existsSync(discoveryPath)).toBe(false)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
      warnSpy.mockRestore()
      if (origLang === undefined) delete process.env.LANG
      else process.env.LANG = origLang
      if (origLcAll === undefined) delete process.env.LC_ALL
      else process.env.LC_ALL = origLcAll
    }
  })

  it("throws ServerStartupError with actionable sandbox diagnostic on exit failure", async () => {
    const root = makeTempDir("kilo-sm-err-")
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

    const errSpy = spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    const logSpy = spyOn(console, "log").mockImplementation(() => {})

    try {
      const manager = new ServerManager(createFakeContext(extDir, storageDir), undefined, undefined, {
        stateDir,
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
      expect(startupErr.userDetails).toContain("Hint:")
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it("terminates an in-flight startServer() process and writes no discovery file when dispose() is called", async () => {
    const root = makeTempDir("kilo-sm-inflight-dispose-")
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

    const errSpy = spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    const logSpy = spyOn(console, "log").mockImplementation(() => {})

    const killCalls: Array<NodeJS.Signals | number | undefined> = []
    let spawnedProc: ReturnType<typeof createFakeProcess> | undefined
    let spawnCount = 0
    let markSpawned!: () => void
    const spawnedReady = new Promise<void>((resolve) => {
      markSpawned = resolve
    })

    try {
      const manager = new ServerManager(createFakeContext(extDir, storageDir), undefined, undefined, {
        stateDir,
        kill: () => true,
        spawn: (() => {
          spawnCount += 1
          const proc = createFakeProcess(61001)
          proc.kill = (sig) => {
            killCalls.push(sig)
            return true
          }
          spawnedProc = proc
          markSpawned()
          return proc
        }) as unknown as typeof import("../../src/util/process").spawn,
      })

      const startPromise = manager.getServer()
      await spawnedReady
      expect(spawnedProc).toBeDefined()
      expect(spawnCount).toBe(1)

      // Dispose while startServer() has not yet emitted a listening port
      manager.dispose()
      expect(killCalls).toEqual(["SIGTERM"])

      // Late stdout port line after dispose must NOT write a discovery file or resolve
      spawnedProc!.stdout.write("kilo server listening on http://127.0.0.1:42000\n")
      spawnedProc!.exitCode = 0
      spawnedProc!.emit("exit", 0, "SIGTERM")

      let caught: unknown
      try {
        await startPromise
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toContain("disposed")
      expect(manager.getInstance()).toBeNull()

      const discoveryPath = path.join(stateDir, `vscode-server-${process.pid}.json`)
      expect(fs.existsSync(discoveryPath)).toBe(false)

      // Calling getServer() after dispose() rejects without spawning
      await expect(manager.getServer()).rejects.toThrow("disposed")
      expect(spawnCount).toBe(1)
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it("caps stderrLines at the last 100 lines during startup failure", async () => {
    const root = makeTempDir("kilo-sm-stderr-cap-")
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

    const errSpy = spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    const logSpy = spyOn(console, "log").mockImplementation(() => {})

    try {
      const manager = new ServerManager(createFakeContext(extDir, storageDir), undefined, undefined, {
        stateDir,
        spawn: (() => {
          const proc = createFakeProcess(62001)
          queueMicrotask(() => {
            const lines = Array.from({ length: 150 }, (_, i) => `stderr-line-${i + 1}`)
            proc.stderr.write(`${lines.join("\n")}\n`)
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
      expect(details).toContain("stderr-line-51")
      expect(details).toContain("stderr-line-150")
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})
