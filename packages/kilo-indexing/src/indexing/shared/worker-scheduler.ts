import pLimit from "p-limit"

/**
 * Worker-wide scheduling shared by every indexing unit that runs in the same worker thread.
 *
 * RATIONALE: All per-tab folder units share one indexing worker. Each unit used to run its own
 * parse and embedding concurrency with no limit across units, so two tabs covering two dozen
 * folders could start two dozen scans at once and exhaust the worker's WebAssembly memory.
 * Limits here are module-level, so they apply per worker thread (one module instance per worker).
 */
export const MAX_CONCURRENT_SCANS = 2
export const MAX_CONCURRENT_FS_WALKS = 2
export const GLOBAL_PARSE_CONCURRENCY = 8
export const GLOBAL_EMBEDDING_CONCURRENCY = 24

type Waiter = {
  key: string
  start(): void
  notify?: (ahead: number) => void
}

const fsWalkLimit = pLimit(MAX_CONCURRENT_FS_WALKS)
const parseLimit = pLimit(GLOBAL_PARSE_CONCURRENCY)
const embeddingLimit = pLimit(GLOBAL_EMBEDDING_CONCURRENCY)
const waiting: Waiter[] = []
let active = 0

function notifyQueue(): void {
  waiting.forEach((waiter, index) => waiter.notify?.(active + index))
}

function drain(): void {
  while (active < MAX_CONCURRENT_SCANS && waiting.length > 0) {
    const next = waiting.shift()!
    active += 1
    next.start()
  }
  notifyQueue()
}

export type ScanTicket = {
  /** Resolves with a release function once a scan slot is free, or `null` when cancelled while queued. */
  ready: Promise<(() => void) | null>
  /** Remove this ticket from the queue (no-op once the slot was granted). */
  cancel(): void
}

export const ScanScheduler = {
  /**
   * Queue a full directory scan. `onQueued` is called whenever the number of scans ahead changes
   * while this ticket is still waiting, so the host can show "Queued" instead of a fake 0%.
   */
  acquireScan(key: string, onQueued?: (ahead: number) => void): ScanTicket {
    let granted = false
    let settle!: (release: (() => void) | null) => void
    const ready = new Promise<(() => void) | null>((resolve) => {
      settle = resolve
    })
    const waiter: Waiter = {
      key,
      notify: onQueued,
      start() {
        granted = true
        let released = false
        settle(() => {
          if (released) return
          released = true
          active -= 1
          drain()
        })
      },
    }
    waiting.push(waiter)
    drain()
    return {
      ready,
      cancel() {
        if (granted) return
        const index = waiting.indexOf(waiter)
        if (index >= 0) waiting.splice(index, 1)
        settle(null)
        notifyQueue()
      },
    }
  },

  fsWalk<T>(task: () => Promise<T>): Promise<T> {
    return fsWalkLimit(task)
  },

  parse<T>(task: () => Promise<T>): Promise<T> {
    return parseLimit(task)
  },

  embed<T>(task: () => Promise<T>): Promise<T> {
    return embeddingLimit(task)
  },

  /** Test hook: how many scans are running and queued. */
  snapshot(): { active: number; queued: number } {
    return { active, queued: waiting.length }
  },
}
