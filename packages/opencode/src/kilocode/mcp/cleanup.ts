import { Effect } from "effect"

type Client = {
  readonly transport?: unknown
  close(): Promise<void>
}

const MAX_STDERR_CHARS = 2048
const SECRET_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|(?:token|api[_-]?key|secret|password)\s*[=:]\s*[^\s,;]+|scopes?\s*[:=]\s*[^\r\n]+)/gi

/** Sanitize and bound routine MCP stderr lines before logging. */
export function sanitizeStderr(raw: string): string {
  const redacted = raw.replace(SECRET_RE, "[REDACTED]")
  return redacted.length > MAX_STDERR_CHARS ? redacted.slice(0, MAX_STDERR_CHARS) + "...[truncated]" : redacted
}

/** Close one MCP client after terminating any spawned stdio descendant processes. */
export const releaseOne = (client: Client, descendants: (pid: number) => Effect.Effect<number[]>) =>
  Effect.gen(function* () {
    const transport = client.transport
    if (
      typeof transport === "object" &&
      transport !== null &&
      "pid" in transport &&
      typeof transport.pid === "number"
    ) {
      for (const child of yield* descendants(transport.pid)) {
        // The child may already have exited.
        yield* Effect.try({ try: () => process.kill(child, "SIGTERM"), catch: () => undefined }).pipe(Effect.ignore)
      }
    }
    yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
  })

/**
 * Closes the clients the MCP state has connected so far. Registered before any server
 * starts, so it also covers a state lookup that is interrupted part way through, when the
 * upstream finalizer has not been registered yet and connected servers would otherwise
 * keep running with no owner. When the lookup completes, the upstream finalizer runs
 * first and empties `clients`, which makes this a no-op.
 */
export const release = (
  state: { clients: Record<string, Client> },
  descendants: (pid: number) => Effect.Effect<number[]>,
) =>
  Effect.suspend(() => {
    const clients = Object.values(state.clients)
    state.clients = {}
    return Effect.forEach(clients, (client) => releaseOne(client, descendants), {
      concurrency: "unbounded",
      discard: true,
    })
  })
