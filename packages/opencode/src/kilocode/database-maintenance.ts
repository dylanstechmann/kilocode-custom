import { Database as SQLite } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"
import { slimToolPart } from "@opencode-ai/core/kilocode/event-storage"

const DEFAULT_BATCH_SIZE = 1000

const SESSION_INDEXES = [
  "CREATE INDEX IF NOT EXISTS `session_time_updated_id_idx` ON `session` (`time_updated` DESC, `id` DESC)",
  "CREATE INDEX IF NOT EXISTS `session_directory_time_updated_idx` ON `session` (`directory`, `time_updated` DESC)",
]

export interface DatabaseStats {
  dbPath: string
  fileBytes: number
  walBytes: number
  pageSize: number
  pageCount: number
  freelistCount: number
  tables: {
    session: number
    message: number
    part: number
    event: number
  }
  redundantRunningToolEvents: number
  bulkyEventRows: number
  bulkyPartRows: number
}

export interface CompactOptions {
  /** Must be explicitly true to mutate the database. Defaults to false (dry-run). */
  apply?: boolean
  /** Optional path to write a consistent backup before applying mutations. */
  backupPath?: string
  /** Run VACUUM + wal_checkpoint(TRUNCATE) when changes freed space (default: true). */
  vacuum?: boolean
  /** Strip heavy ephemeral diff/before/after metadata from `part` rows as well (default: true). */
  stripParts?: boolean
  /** Max rows processed per chunk transaction (default: 1000). */
  batchSize?: number
}

export interface CompactionReport {
  applied: boolean
  backupPath?: string
  before: DatabaseStats
  after: DatabaseStats
  prunedRunningToolEvents: number
  slimmedEventRows: number
  slimmedPartRows: number
  vacuumed: boolean
  reclaimedBytes: number
  durationMs: number
}

function fileSize(target: string): number {
  try {
    return fs.statSync(target).size
  } catch {
    return 0
  }
}

function hasTable(db: SQLite, name: string): boolean {
  const row = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as {
    ok: number
  } | null
  return row?.ok === 1
}

function countTable(db: SQLite, name: string): number {
  if (!hasTable(db, name)) return 0
  const row = db.query(`SELECT COUNT(*) AS count FROM "${name}"`).get() as { count: number } | null
  return row?.count ?? 0
}

export { slimToolPart as slimToolPartObject }

const REDUNDANT_RUNNING_EVENTS_SQL = `
  SELECT e.id
  FROM event e
  WHERE e.type = 'message.part.updated.1'
    AND json_valid(e.data)
    AND json_extract(e.data, '$.part.type') = 'tool'
    AND json_extract(e.data, '$.part.state.status') = 'running'
    AND EXISTS (
      SELECT 1
      FROM event newer
      WHERE newer.aggregate_id = e.aggregate_id
        AND newer.seq > e.seq
        AND newer.type = 'message.part.updated.1'
        AND json_valid(newer.data)
        AND json_extract(newer.data, '$.part.id') = json_extract(e.data, '$.part.id')
    )
`

const BULKY_EVENT_ROWS_WHERE = `
  type = 'message.part.updated.1'
  AND json_valid(data)
  AND json_extract(data, '$.part.type') = 'tool'
  AND (
    json_extract(data, '$.part.state.metadata.diff') IS NOT NULL
    OR json_extract(data, '$.part.state.metadata.filediff.before') IS NOT NULL
    OR json_extract(data, '$.part.state.metadata.filediff.after') IS NOT NULL
    OR json_type(data, '$.part.state.metadata.files') = 'array'
    OR json_type(data, '$.part.state.metadata.results') = 'array'
  )
`

const BULKY_PART_ROWS_WHERE = `
  json_valid(data)
  AND json_extract(data, '$.type') = 'tool'
  AND (
    json_extract(data, '$.state.metadata.diff') IS NOT NULL
    OR json_extract(data, '$.state.metadata.filediff.before') IS NOT NULL
    OR json_extract(data, '$.state.metadata.filediff.after') IS NOT NULL
    OR json_type(data, '$.state.metadata.files') = 'array'
    OR json_type(data, '$.state.metadata.results') = 'array'
  )
`

function collectStats(db: SQLite, dbPath: string): DatabaseStats {
  const pageSize = (db.query("PRAGMA page_size").get() as { page_size: number } | null)?.page_size ?? 4096
  const pageCount = (db.query("PRAGMA page_count").get() as { page_count: number } | null)?.page_count ?? 0
  const freelistCount =
    (db.query("PRAGMA freelist_count").get() as { freelist_count: number } | null)?.freelist_count ?? 0

  const hasEvent = hasTable(db, "event")
  const hasPart = hasTable(db, "part")

  const redundantRunningToolEvents = hasEvent
    ? ((db.query(`SELECT COUNT(*) AS count FROM (${REDUNDANT_RUNNING_EVENTS_SQL})`).get() as { count: number } | null)
        ?.count ?? 0)
    : 0
  const bulkyEventRows = hasEvent
    ? ((
        db.query(`SELECT COUNT(*) AS count FROM event WHERE ${BULKY_EVENT_ROWS_WHERE}`).get() as {
          count: number
        } | null
      )?.count ?? 0)
    : 0
  const bulkyPartRows = hasPart
    ? ((db.query(`SELECT COUNT(*) AS count FROM part WHERE ${BULKY_PART_ROWS_WHERE}`).get() as { count: number } | null)
        ?.count ?? 0)
    : 0

  return {
    dbPath,
    fileBytes: fileSize(dbPath),
    walBytes: fileSize(`${dbPath}-wal`),
    pageSize,
    pageCount,
    freelistCount,
    tables: {
      session: countTable(db, "session"),
      message: countTable(db, "message"),
      part: countTable(db, "part"),
      event: countTable(db, "event"),
    },
    redundantRunningToolEvents,
    bulkyEventRows,
    bulkyPartRows,
  }
}

/** Read-only inspection of a Kilo SQLite database. Never modifies the database file. */
export function inspectDatabase(dbPath: string): DatabaseStats {
  const resolved = path.resolve(dbPath)
  if (!fs.existsSync(resolved)) {
    throw new Error(`Database file does not exist: ${resolved}`)
  }
  const db = new SQLite(resolved, { readonly: true, create: false })
  try {
    db.run("PRAGMA busy_timeout = 2000")
    return collectStats(db, resolved)
  } finally {
    db.close()
  }
}

function slimTableRows(
  db: SQLite,
  table: "event" | "part",
  whereSql: string,
  batchSize: number,
  rewrite: (parsed: Record<string, unknown>) => Record<string, unknown> | undefined,
): number {
  if (!hasTable(db, table)) return 0
  const selectBatch = db.query(`SELECT id, data FROM "${table}" WHERE id > ? AND (${whereSql}) ORDER BY id ASC LIMIT ?`)
  const updateRow = db.query(`UPDATE "${table}" SET data = ? WHERE id = ?`)
  const updateTx = db.transaction((updates: Array<{ id: string; data: string }>) => {
    for (const u of updates) updateRow.run(u.data, u.id)
  })
  let slimmed = 0
  let cursor = ""
  while (true) {
    const rows = selectBatch.all(cursor, batchSize) as Array<{ id: string; data: string }>
    if (rows.length === 0) break
    cursor = rows.at(-1)!.id
    const updates: Array<{ id: string; data: string }> = []
    for (const row of rows) {
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(row.data) as Record<string, unknown>
      } catch {
        continue
      }
      const next = rewrite(parsed)
      if (!next) continue
      updates.push({ id: row.id, data: JSON.stringify(next) })
    }
    if (updates.length > 0) {
      updateTx(updates)
      slimmed += updates.length
    }
  }
  return slimmed
}

/**
 * Safely inspect or compact a Kilo SQLite database offline.
 *
 * Defaults to dry-run (`apply: false`). When `apply: true`, requires exclusive write access
 * (failing fast if another process holds a write lock), optionally writes a consistent backup
 * via `VACUUM INTO`, prunes superseded running tool-progress rows from `event`, strips bulky
 * ephemeral filediff/diff blobs, installs session indexes, and optionally runs `VACUUM`.
 */
export function compactDatabase(dbPath: string, opts: CompactOptions = {}): CompactionReport {
  const started = Date.now()
  const resolved = path.resolve(dbPath)
  if (!fs.existsSync(resolved)) {
    throw new Error(`Database file does not exist: ${resolved}`)
  }

  const apply = opts.apply === true
  const batchSize = Math.max(100, Math.min(opts.batchSize ?? DEFAULT_BATCH_SIZE, 10_000))
  const stripParts = opts.stripParts !== false
  const wantVacuum = opts.vacuum !== false

  if (!apply) {
    const stats = inspectDatabase(resolved)
    return {
      applied: false,
      before: stats,
      after: stats,
      prunedRunningToolEvents: 0,
      slimmedEventRows: 0,
      slimmedPartRows: 0,
      vacuumed: false,
      reclaimedBytes: 0,
      durationMs: Date.now() - started,
    }
  }

  const db = new SQLite(resolved, { readwrite: true, create: false })
  try {
    db.run("PRAGMA busy_timeout = 2000")
    db.run("PRAGMA foreign_keys = ON")

    // Fail fast before any backup or mutation if another process holds a write lock.
    db.run("BEGIN IMMEDIATE")
    db.run("ROLLBACK")

    const before = collectStats(db, resolved)
    let backupTarget: string | undefined
    if (opts.backupPath) {
      backupTarget = path.resolve(opts.backupPath)
      if (fs.existsSync(backupTarget)) {
        throw new Error(`Backup path already exists: ${backupTarget}`)
      }
      fs.mkdirSync(path.dirname(backupTarget), { recursive: true })
      const escaped = backupTarget.replaceAll("'", "''")
      db.run(`VACUUM INTO '${escaped}'`)
    }

    let prunedRunningToolEvents = 0
    if (hasTable(db, "event")) {
      const selectBatch = db.query(`${REDUNDANT_RUNNING_EVENTS_SQL} LIMIT ?`)
      const deleteRow = db.query("DELETE FROM event WHERE id = ?")
      const deleteTx = db.transaction((ids: string[]) => {
        for (const id of ids) deleteRow.run(id)
      })
      while (true) {
        const rows = selectBatch.all(batchSize) as Array<{ id: string }>
        if (rows.length === 0) break
        deleteTx(rows.map((r) => r.id))
        prunedRunningToolEvents += rows.length
      }
    }

    const slimmedEventRows = slimTableRows(db, "event", BULKY_EVENT_ROWS_WHERE, batchSize, (parsed) => {
      const part = parsed.part
      if (!part || typeof part !== "object") return undefined
      const slim = slimToolPart(part as Record<string, unknown>)
      return slim.changed ? { ...parsed, part: slim.value } : undefined
    })

    const slimmedPartRows = stripParts
      ? slimTableRows(db, "part", BULKY_PART_ROWS_WHERE, batchSize, (parsed) => {
          const slim = slimToolPart(parsed)
          return slim.changed ? slim.value : undefined
        })
      : 0

    if (hasTable(db, "session")) {
      for (const stmt of SESSION_INDEXES) db.run(stmt)
    }
    db.run("PRAGMA optimize")

    let vacuumed = false
    const mutated = prunedRunningToolEvents > 0 || slimmedEventRows > 0 || slimmedPartRows > 0
    const preVacFree =
      (db.query("PRAGMA freelist_count").get() as { freelist_count: number } | null)?.freelist_count ?? 0
    if (wantVacuum && (mutated || preVacFree > 0)) {
      db.run("VACUUM")
      db.run("PRAGMA wal_checkpoint(TRUNCATE)")
      vacuumed = true
    }

    const after = collectStats(db, resolved)
    const beforeTotal = before.fileBytes + before.walBytes
    const afterTotal = after.fileBytes + after.walBytes
    return {
      applied: true,
      backupPath: backupTarget,
      before,
      after,
      prunedRunningToolEvents,
      slimmedEventRows,
      slimmedPartRows,
      vacuumed,
      reclaimedBytes: Math.max(0, beforeTotal - afterTotal),
      durationMs: Date.now() - started,
    }
  } finally {
    db.close()
  }
}
