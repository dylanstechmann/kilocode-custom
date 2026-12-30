import { Effect, Formatter, Logger, type LogLevel } from "effect" // kilocode_change - Effect for rotating file logger
import fs from "fs/promises" // kilocode_change
import path from "path"
import { Global } from "../global"
import { runID } from "./shared"

// kilocode_change start - size-bounded rotation for opencode.log
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_FILES = 3
const ROTATE_CHECK_BYTES = 256 * 1024

async function rotate(file: string, maxBytes: number, maxFiles: number) {
  const stat = await fs.stat(file).catch(() => undefined)
  if (!stat || stat.size < maxBytes) return
  if (maxFiles <= 1) {
    await fs.unlink(file).catch(() => {})
    return
  }
  for (let i = maxFiles - 1; i >= 1; i--) {
    const src = i === 1 ? file : `${file}.${i - 1}`
    const dst = `${file}.${i}`
    await fs.rename(src, dst).catch(() => {})
  }
}
// kilocode_change end

function formatter(id: string = runID) {
  return Logger.map(Logger.formatStructured, (output) => {
    const messages = Array.isArray(output.message) ? output.message : [output.message]
    return [
      ["timestamp", output.timestamp],
      ["level", output.level],
      ["run", id],
      ...messages.flatMap((value) => (plain(value) ? flatten(value) : [["message", value] as const])),
      ...(output.cause === undefined ? [] : [["cause", output.cause] as const]),
      ...flatten(output.spans),
      ...flatten(output.annotations),
    ]
      .map(([key, value]) => `${key}=${format(value)}`)
      .join(" ")
  })
}

function flatten(
  input: Record<string, unknown>,
  prefix = "",
  seen = new WeakSet<object>(),
): Array<readonly [string, unknown]> {
  if (seen.has(input)) return [[prefix, "[Circular]"]]
  seen.add(input)
  const entries = Object.entries(input)
  if (entries.length === 0 && prefix) return [[prefix, input]]
  return entries.flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key
    return plain(value) ? flatten(value, path, seen) : [[path, value] as const]
  })
}

function plain(input: unknown): input is Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false
  const prototype = Object.getPrototypeOf(input)
  return prototype === Object.prototype || prototype === null
}

function format(input: unknown) {
  const value = typeof input === "string" ? input : Formatter.format(input)
  return /^[^\s="\\]+$/.test(value) ? value : JSON.stringify(value)
}

// kilocode_change start - size-bounded rotating file logger (prevents unbounded opencode.log growth)
export function fileLogger(
  file = path.join(Global.Path.log, "opencode.log"),
  id: string = runID,
  opts?: { maxBytes?: number; maxFiles?: number },
) {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES
  const maxFiles = opts?.maxFiles ?? DEFAULT_MAX_FILES
  const checkAt = Math.min(ROTATE_CHECK_BYTES, maxBytes)
  const fmt = formatter(id)

  return Effect.acquireRelease(
    Effect.promise(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await rotate(file, maxBytes, maxFiles)
      let handle: fs.FileHandle | undefined = await fs.open(file, "a")
      let pending: string[] = []
      let pendingBytes = 0
      let sinceCheck = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      let chain = Promise.resolve()
      let closing = false
      let closed = false

      const flush = () => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        if (pending.length === 0) return chain
        const chunk = pending.join("")
        const bytes = pendingBytes
        pending = []
        pendingBytes = 0
        chain = chain
          .then(async () => {
            if (!handle) {
              if (closed) return
              handle = await fs.open(file, "a")
            }
            await handle.write(chunk)
            sinceCheck += bytes
            if (!closing && !closed && sinceCheck >= checkAt) {
              sinceCheck = 0
              const stat = await handle.stat().catch(() => undefined)
              if (stat && stat.size >= maxBytes) {
                await handle.close().catch(() => {})
                handle = undefined
                await rotate(file, maxBytes, maxFiles)
                handle = await fs.open(file, "a")
              }
            }
          })
          .catch(() => {})
        return chain
      }

      const logger = Logger.make((options) => {
        if (closing || closed) return
        const line = fmt.log(options) + "\n"
        pending.push(line)
        pendingBytes += Buffer.byteLength(line)
        if (pendingBytes >= 64 * 1024) {
          void flush()
          return
        }
        if (!timer) {
          timer = setTimeout(() => void flush(), 50)
          timer.unref?.()
        }
      })

      return {
        logger,
        close: async () => {
          closing = true
          await flush()
          await chain
          closed = true
          if (handle) {
            await handle.close().catch(() => {})
            handle = undefined
          }
        },
      }
    }),
    (state) => Effect.promise(() => state.close()).pipe(Effect.ignore),
  ).pipe(Effect.map((state) => state.logger))
}
// kilocode_change end

const stderrLogger = Logger.make((options) => process.stderr.write(formatter().log(options) + "\n"))

export function minimumLogLevel() {
  const value = process.env.KILO_LOG_LEVEL?.toUpperCase()
  const levels = {
    DEBUG: "Debug",
    INFO: "Info",
    WARN: "Warn",
    ERROR: "Error",
  } as const satisfies Record<string, LogLevel.LogLevel>
  return value && value in levels ? levels[value as keyof typeof levels] : levels.INFO
}

export function loggers() {
  return process.env.KILO_PRINT_LOGS === "1" ? [fileLogger(), stderrLogger] : [fileLogger()]
}

export * as Logging from "./logging"
