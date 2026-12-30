type Entry = {
  debug(message?: unknown, extra?: Record<string, unknown>): void
  info(message?: unknown, extra?: Record<string, unknown>): void
  warn(message?: unknown, extra?: Record<string, unknown>): void
  error(message?: unknown, extra?: Record<string, unknown>): void
  tag(key: string, value: string): Entry
  clone(): Entry
  time(
    message: string,
    extra?: Record<string, unknown>,
  ): {
    stop(): void
    [Symbol.dispose](): void
  }
}

const enabled = process.env.KILO_INDEXING_LOG === "1" || process.env.KILO_INDEXING_LOG === "true"

function serialize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "bigint") return value.toString()
  if (value instanceof Error) {
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack } : {}),
      ...(value.cause !== undefined && depth < 3 ? { cause: serialize(value.cause, depth + 1, seen) } : {}),
    }
  }
  if (!value || typeof value !== "object") return value
  if (seen.has(value)) return "[Circular]"
  if (depth >= 3) return Object.prototype.toString.call(value)
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => serialize(item, depth + 1, seen))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = serialize(v, depth + 1, seen)
  }
  return out
}

export namespace Log {
  export type Logger = Entry

  export function create(input: Record<string, unknown> = {}): Entry {
    const tags = { ...input }

    function write(level: string, message?: unknown, extra?: Record<string, unknown>) {
      if (!enabled && level !== "WARN" && level !== "ERROR") return

      const payload: Record<string, unknown> = {
        level,
        time: new Date().toISOString(),
        message: serialize(message),
        ...tags,
      }
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          payload[k] = serialize(v)
        }
      }
      try {
        console.error(JSON.stringify(payload))
      } catch {
        console.error(JSON.stringify({ level, time: payload.time, message: String(message) }))
      }
    }

    const log: Entry = {
      debug(message, extra) {
        write("DEBUG", message, extra)
      },
      info(message, extra) {
        write("INFO", message, extra)
      },
      warn(message, extra) {
        write("WARN", message, extra)
      },
      error(message, extra) {
        write("ERROR", message, extra)
      },
      tag(key, value) {
        tags[key] = value
        return log
      },
      clone() {
        return create(tags)
      },
      time(message, extra) {
        const start = Date.now()
        const stop = () => {
          write("INFO", message, { duration: Date.now() - start, ...extra })
        }
        return {
          stop,
          [Symbol.dispose]() {
            stop()
          },
        }
      },
    }

    return log
  }
}
