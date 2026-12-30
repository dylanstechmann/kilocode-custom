import { describe, expect, test } from "bun:test"
import { FileFinder, type InitOptions } from "@ff-labs/fff-bun"
import "@opencode-ai/core/filesystem"
import { Fff } from "@opencode-ai/core/filesystem/fff.bun"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import fs from "node:fs/promises"
import path from "path"
import { Cause, Context, Effect, Fiber, Layer, Scope } from "effect"
import { allowed, message, notices } from "@opencode-ai/core/kilocode/fff"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"

describe("FFF scanning boundaries", () => {
  test.each(["/", "/workspace/..", "C:\\", "D:/", "\\\\server\\share\\", "\\\\?\\C:\\", "\\\\?\\UNC\\server\\share\\"])(
    "blocks filesystem root %s",
    (directory) => expect(allowed(directory)).toBe(false),
  )

  test("blocks broad scans and warns for home/root aliases without blocking scoped file tools", async () => {
    await using tmp = await tmpdir()
    const home = process.env.KILO_TEST_HOME
    const disabled = Flag.KILO_DISABLE_FFF
    const create = FileFinder.create
    const calls = { native: 0, walk: 0 }
    const root = path.parse(tmp.path).root
    const project = path.join(tmp.path, "project")
    const alias = path.join(tmp.path, "alias")
    const link = path.join(tmp.path, "root")
    const kind = process.platform === "win32" ? "junction" : "dir"
    await fs.mkdir(project)
    await fs.writeFile(path.join(project, "file.ts"), "needle\n")
    await fs.symlink(tmp.path, alias, kind)
    await fs.symlink(root, link, kind)
    process.env.KILO_TEST_HOME = tmp.path
    FileFinder.create = () => {
      calls.native++
      return { ok: false, error: "unexpected native index" }
    }
    try {
      expect(allowed(project)).toBe(true)
      expect(notices(project)).toEqual([])
      await Effect.runPromise(
        Effect.gen(function* () {
          const { FileSystemSearch } = yield* Effect.promise(() => import("@opencode-ai/core/filesystem/search"))
          const native = yield* Ripgrep.Service
          const source = FileSystemSearch.locationLayer.pipe(
            Layer.provide(
              Layer.succeed(Ripgrep.Service, {
                ...native,
                find: () => Effect.sync(() => (calls.walk++, [])),
              }),
            ),
            Layer.provide(FSUtil.defaultLayer),
          )
          for (const value of [false, true]) {
            Flag.KILO_DISABLE_FFF = value
            for (const directory of [root, tmp.path, alias, link]) {
              expect(allowed(directory)).toBe(false)
              expect(notices(directory)).toEqual([{ path: directory, message }])
              const context = yield* Layer.build(
                source.pipe(
                  Layer.provide(
                    Layer.succeed(
                      Location.Service,
                      Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
                    ),
                  ),
                  Layer.fresh,
                ),
              )
              yield* Effect.yieldNow
              const service = Context.get(context, FileSystemSearch.Service)
              expect(yield* service.find({ query: "file" })).toEqual([])
              if (directory !== tmp.path) continue
              const path = RelativePath.make("project")
              expect((yield* service.glob({ pattern: "*.ts", path })).map((item) => item.path)).toHaveLength(1)
              expect((yield* service.grep({ pattern: "needle", path })).map((item) => item.text)).toEqual(["needle\n"])
            }
          }
          expect(calls).toEqual({ native: 0, walk: 0 })
          yield* Effect.promise(() => fs.unlink(alias).then(() => fs.symlink(project, alias, kind)))
          const context = yield* Layer.build(
            FileSystemSearch.fffLayer.pipe(
              Layer.provide(FSUtil.defaultLayer),
              Layer.provide(
                Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(alias) }))),
              ),
            ),
          )
          const service = Context.get(context, FileSystemSearch.Service)
          for (const directory of [root, tmp.path]) {
            yield* Effect.promise(() => fs.unlink(alias).then(() => fs.symlink(directory, alias, kind)))
            for (const request of [
              service.find({ query: "" }).pipe(Effect.asVoid),
              service.glob({ pattern: "*" }).pipe(Effect.asVoid),
              service.grep({ pattern: "needle" }).pipe(Effect.asVoid),
            ]) {
              const result = yield* Effect.exit(request)
              expect(result._tag).toBe("Failure")
              if (result._tag === "Failure") expect(Cause.pretty(result.cause)).toContain(message)
            }
          }
          expect(calls).toEqual({ native: 0, walk: 0 })
        }).pipe(Effect.provide(LayerNode.compile(Ripgrep.node)), Effect.scoped),
      )
    } finally {
      FileFinder.create = create
      Flag.KILO_DISABLE_FFF = disabled
      if (home === undefined) delete process.env.KILO_TEST_HOME
      if (home !== undefined) process.env.KILO_TEST_HOME = home
    }
  })
})

describe("FFF lifecycle", () => {
  test("retries a failed first search and reuses one picker", async () => {
    if (!Fff.available()) return

    const dir = await tmpdir()
    const create = FileFinder.create
    const calls = { create: 0, destroy: 0, opts: undefined as InitOptions | undefined }
    try {
      FileFinder.create = (opts) => {
        calls.create++
        if (calls.create === 1) return { ok: false, error: "transient failure" }
        calls.opts = opts
        const result = create(opts)
        if (!result.ok) return result
        const destroy = result.value.destroy.bind(result.value)
        result.value.destroy = () => {
          calls.destroy++
          destroy()
        }
        return result
      }

      await Effect.runPromise(
        Effect.acquireUseRelease(
          Scope.make(),
          (scope) =>
            Effect.gen(function* () {
              const { FileSystemSearch } = yield* Effect.promise(() => import("@opencode-ai/core/filesystem/search"))
              const layer = FileSystemSearch.fffLayer.pipe(
                Layer.provide(FSUtil.defaultLayer),
                Layer.provide(
                  Layer.succeed(
                    Location.Service,
                    Location.Service.of(
                      location(
                        { directory: AbsolutePath.make(dir.path) },
                        { vcs: { type: "git", store: AbsolutePath.make(path.join(dir.path, ".git")) } },
                      ),
                    ),
                  ),
                ),
              )
              const context = yield* Layer.buildWithScope(layer, scope)
              const service = Context.get(context, FileSystemSearch.Service)
              expect(calls.create).toBe(0)

              const first = yield* Effect.exit(
                Effect.all(
                  [
                    service.find({ query: "", type: "file", limit: 1 }),
                    service.find({ query: "", type: "file", limit: 1 }),
                  ],
                  { concurrency: "unbounded" },
                ),
              )
              expect(first._tag).toBe("Failure")
              expect(calls.create).toBe(1)

              yield* service.find({ query: "", type: "file", limit: 1 })
              expect(calls.create).toBe(2)
              expect(calls.opts?.disableMmapCache).toBe(true)
              expect(calls.opts?.disableContentIndexing).toBe(true)
              expect(calls.opts).not.toHaveProperty("enableFsRootScanning")
              expect(calls.opts).not.toHaveProperty("enableHomeDirScanning")

              yield* service.find({ query: "", type: "file", limit: 1 })
              expect(calls.create).toBe(2)
              expect(calls.destroy).toBe(0)
            }),
          (scope, exit) => Scope.close(scope, exit),
        ),
      )
      expect(calls.destroy).toBe(1)
    } finally {
      FileFinder.create = create
      await dir[Symbol.asyncDispose]()
    }
  })

  test("reuses one native picker when waitForScan times out and falls back to ripgrep for glob/grep", async () => {
    if (!Fff.available()) return

    const dir = await tmpdir()
    await fs.writeFile(path.join(dir.path, "alpha.ts"), "export const needle = 1\n")
    const create = FileFinder.create
    const calls = { create: 0, destroy: 0, wait: 0 }
    try {
      FileFinder.create = (opts) => {
        calls.create++
        const result = create(opts)
        if (!result.ok) return result
        const destroy = result.value.destroy.bind(result.value)
        result.value.destroy = () => {
          calls.destroy++
          destroy()
        }
        result.value.waitForScan = async () => {
          calls.wait++
          return { ok: true, value: false }
        }
        return result
      }

      await Effect.runPromise(
        Effect.acquireUseRelease(
          Scope.make(),
          (scope) =>
            Effect.gen(function* () {
              const { FileSystemSearch } = yield* Effect.promise(() => import("@opencode-ai/core/filesystem/search"))
              const layer = FileSystemSearch.fffLayer.pipe(
                Layer.provide(FSUtil.defaultLayer),
                Layer.provide(LayerNode.compile(Ripgrep.node)),
                Layer.provide(
                  Layer.succeed(
                    Location.Service,
                    Location.Service.of(location({ directory: AbsolutePath.make(dir.path) })),
                  ),
                ),
              )
              const context = yield* Layer.buildWithScope(layer, scope)
              const service = Context.get(context, FileSystemSearch.Service)

              // Repeated searches while initial scan has not completed must reuse the single Fff handle.
              yield* service.find({ query: "alpha", type: "file", limit: 10 })
              yield* service.find({ query: "alpha", type: "directory", limit: 10 })
              const globbed = yield* service.glob({ pattern: "*.ts" })
              const grepped = yield* service.grep({ pattern: "needle" })

              expect(calls.create).toBe(1)
              expect(calls.destroy).toBe(0)
              // Subsequent non-blocking probes use timeout 0 instead of re-blocking for 2.5s.
              expect(calls.wait).toBeGreaterThanOrEqual(1)
              expect(globbed.map((item) => String(item.path))).toEqual(["alpha.ts"])
              expect(grepped.map((item) => String(item.entry.path))).toEqual(["alpha.ts"])
            }),
          (scope, exit) => Scope.close(scope, exit),
        ),
      )
      expect(calls.destroy).toBe(1)
    } finally {
      FileFinder.create = create
      await dir[Symbol.asyncDispose]()
    }
  })

  test("interrupting a search during waitForScan does not destroy the shared picker and skips blocking while isScanning is true", async () => {
    if (!Fff.available()) return

    const dir = await tmpdir()
    await fs.writeFile(path.join(dir.path, "alpha.ts"), "export const needle = 1\n")
    const create = FileFinder.create
    const calls = { create: 0, destroy: 0, timeouts: [] as Array<number | undefined> }
    let scanning = true
    const waitStarted = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<{ ok: true; value: boolean }>()
    try {
      FileFinder.create = (opts) => {
        calls.create++
        const result = create(opts)
        if (!result.ok) return result
        const destroy = result.value.destroy.bind(result.value)
        result.value.destroy = () => {
          calls.destroy++
          destroy()
        }
        result.value.isScanning = () => scanning
        result.value.waitForScan = async (timeoutMs?: number) => {
          calls.timeouts.push(timeoutMs)
          if (calls.timeouts.length === 1) {
            waitStarted.resolve()
            return gate.promise
          }
          return { ok: true, value: !scanning }
        }
        return result
      }

      await Effect.runPromise(
        Effect.acquireUseRelease(
          Scope.make(),
          (scope) =>
            Effect.gen(function* () {
              const { FileSystemSearch } = yield* Effect.promise(() => import("@opencode-ai/core/filesystem/search"))
              const layer = FileSystemSearch.fffLayer.pipe(
                Layer.provide(FSUtil.defaultLayer),
                Layer.provide(LayerNode.compile(Ripgrep.node)),
                Layer.provide(
                  Layer.succeed(
                    Location.Service,
                    Location.Service.of(location({ directory: AbsolutePath.make(dir.path) })),
                  ),
                ),
              )
              const context = yield* Layer.buildWithScope(layer, scope)
              const service = Context.get(context, FileSystemSearch.Service)

              // Start two concurrent searches while the initial wait is in flight, then interrupt the first.
              const fiber1 = yield* Effect.forkChild(service.glob({ pattern: "*.ts" }))
              const fiber2 = yield* Effect.forkChild(service.glob({ pattern: "*.ts" }))
              yield* Effect.promise(() => waitStarted.promise)
              yield* Effect.yieldNow
              yield* Fiber.interrupt(fiber1)

              // Interrupting fiber1 must NOT destroy or respawn the native picker.
              expect(calls.create).toBe(1)
              expect(calls.destroy).toBe(0)
              expect(calls.timeouts).toHaveLength(1)

              // Initial wait times out: fiber2 falls back to ripgrep.
              gate.resolve({ ok: true, value: false })
              const res2 = yield* Fiber.join(fiber2)
              expect(res2.map((item) => String(item.path))).toEqual(["alpha.ts"])

              // While isScanning() is still true, follow-up searches must NOT call waitForScan again.
              const res3 = yield* service.grep({ pattern: "needle" })
              expect(res3.map((item) => String(item.entry.path))).toEqual(["alpha.ts"])
              expect(calls.timeouts).toHaveLength(1)
              expect(calls.create).toBe(1)
              expect(calls.destroy).toBe(0)

              // Once background scan finishes, a 0ms probe promotes entry.scanned = true.
              scanning = false
              const res4 = yield* service.glob({ pattern: "*.ts" })
              expect(res4.map((item) => String(item.path))).toEqual(["alpha.ts"])
              expect(calls.timeouts).toEqual([2_500, 0])
              // Subsequent calls no longer probe waitForScan at all.
              yield* service.glob({ pattern: "*.ts" })
              expect(calls.timeouts).toEqual([2_500, 0])
            }),
          (scope, exit) => Scope.close(scope, exit),
        ),
      )
      expect(calls.destroy).toBe(1)
    } finally {
      FileFinder.create = create
      await dir[Symbol.asyncDispose]()
    }
  })
})
