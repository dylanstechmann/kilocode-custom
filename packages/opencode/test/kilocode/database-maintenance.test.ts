import { Database as SQLite } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { compactDatabase, inspectDatabase } from "../../src/kilocode/database-maintenance"
import { parseCompactArgs } from "../../script/compact-kilo-db"

function seedDatabase(dbPath: string) {
  const db = new SQLite(dbPath, { create: true, readwrite: true })
  try {
    db.run("PRAGMA journal_mode = WAL")
    db.run(`CREATE TABLE session (id text PRIMARY KEY, directory text NOT NULL, time_updated integer NOT NULL)`)
    db.run(`CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL)`)
    db.run(
      `CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL)`,
    )
    db.run(
      `CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL, seq integer NOT NULL, type text NOT NULL, data text NOT NULL)`,
    )

    db.run(`INSERT INTO session VALUES ('ses_1', '/repo', 1000)`)
    db.run(`INSERT INTO message VALUES ('msg_1', 'ses_1', '{"role":"assistant"}')`)

    const big = "X".repeat(20_000)
    const smallPatch = "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-a\n+b\n"

    // 3 intermediate running shell events + 1 final completed event for prt_shell
    for (let seq = 0; seq < 3; seq++) {
      db.run(`INSERT INTO event VALUES (?, 'ses_1', ?, 'message.part.updated.1', ?)`, [
        `evt_shell_${seq}`,
        seq,
        JSON.stringify({
          sessionID: "ses_1",
          time: seq,
          part: {
            id: "prt_shell",
            type: "tool",
            tool: "bash",
            state: { status: "running", metadata: { output: big.slice(0, (seq + 1) * 5000) } },
          },
        }),
      ])
    }
    db.run(`INSERT INTO event VALUES ('evt_shell_done', 'ses_1', 3, 'message.part.updated.1', ?)`, [
      JSON.stringify({
        sessionID: "ses_1",
        time: 3,
        part: {
          id: "prt_shell",
          type: "tool",
          tool: "bash",
          state: { status: "completed", output: "ok", metadata: { output: "ok" } },
        },
      }),
    ])

    // 1 edit event + part with bulky filediff.before/after and raw diff
    const bulkyPart = {
      id: "prt_edit",
      type: "tool",
      tool: "edit",
      state: {
        status: "completed",
        metadata: {
          diff: big,
          filediff: { file: "a.ts", before: big, after: big, additions: 1, deletions: 1, patch: smallPatch },
        },
      },
    }
    db.run(`INSERT INTO event VALUES ('evt_edit', 'ses_1', 4, 'message.part.updated.1', ?)`, [
      JSON.stringify({ sessionID: "ses_1", time: 4, part: bulkyPart }),
    ])
    db.run(`INSERT INTO part VALUES ('prt_edit', 'msg_1', 'ses_1', ?)`, [JSON.stringify(bulkyPart)])

    // 1 still-running tool event with NO newer update — must NOT be pruned
    db.run(`INSERT INTO event VALUES ('evt_active_running', 'ses_1', 5, 'message.part.updated.1', ?)`, [
      JSON.stringify({
        sessionID: "ses_1",
        time: 5,
        part: {
          id: "prt_live",
          type: "tool",
          tool: "bash",
          state: { status: "running", metadata: { output: "live" } },
        },
      }),
    ])
  } finally {
    db.close()
  }
}

describe("database-maintenance", () => {
  test("dry-run inspects without mutating the database", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-db-maint-dry-"))
    try {
      const dbPath = path.join(dir, "kilo.db")
      seedDatabase(dbPath)
      const report = compactDatabase(dbPath, { apply: false })
      expect(report.applied).toBe(false)
      expect(report.before.tables.event).toBe(6)
      expect(report.before.redundantRunningToolEvents).toBe(3)
      expect(report.before.bulkyEventRows).toBe(1)
      expect(report.before.bulkyPartRows).toBe(1)
      expect(report.prunedRunningToolEvents).toBe(0)
      expect(report.vacuumed).toBe(false)

      const verify = inspectDatabase(dbPath)
      expect(verify.tables.event).toBe(6)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("apply creates backup, prunes superseded running events, strips bulky metadata, adds indexes, and vacuums", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-db-maint-apply-"))
    try {
      const dbPath = path.join(dir, "kilo.db")
      const backupPath = path.join(dir, "backup", "kilo.backup.db")
      seedDatabase(dbPath)

      const report = compactDatabase(dbPath, { apply: true, backupPath })
      expect(report.applied).toBe(true)
      expect(report.backupPath).toBe(backupPath)
      expect(fs.existsSync(backupPath)).toBe(true)
      expect(report.prunedRunningToolEvents).toBe(3)
      expect(report.slimmedEventRows).toBe(1)
      expect(report.slimmedPartRows).toBe(1)
      expect(report.vacuumed).toBe(true)
      expect(report.after.tables.event).toBe(3)
      expect(report.after.redundantRunningToolEvents).toBe(0)
      expect(report.after.bulkyEventRows).toBe(0)
      expect(report.after.bulkyPartRows).toBe(0)
      expect(report.after.fileBytes + report.after.walBytes).toBeLessThan(
        report.before.fileBytes + report.before.walBytes,
      )

      // Verify remaining events preserve completed + active running + slimmed patch
      const db = new SQLite(dbPath, { readonly: true })
      try {
        const ids = (db.query("SELECT id FROM event ORDER BY seq ASC").all() as Array<{ id: string }>).map((r) => r.id)
        expect(ids).toEqual(["evt_shell_done", "evt_edit", "evt_active_running"])

        const editPart = JSON.parse(
          (db.query("SELECT data FROM part WHERE id = 'prt_edit'").get() as { data: string }).data,
        )
        expect(editPart.state.metadata.diff).toBeUndefined()
        expect(editPart.state.metadata.filediff.before).toBeUndefined()
        expect(editPart.state.metadata.filediff.after).toBeUndefined()
        expect(editPart.state.metadata.filediff.patch).toContain("+b")

        const indexes = (
          db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session'").all() as Array<{
            name: string
          }>
        ).map((r) => r.name)
        expect(indexes).toContain("session_time_updated_id_idx")
        expect(indexes).toContain("session_directory_time_updated_idx")
      } finally {
        db.close()
      }

      // Backup still holds original 6 events untouched
      expect(inspectDatabase(backupPath).tables.event).toBe(6)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("refuses to overwrite an existing backup file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-db-maint-exists-"))
    try {
      const dbPath = path.join(dir, "kilo.db")
      const backupPath = path.join(dir, "existing.db")
      seedDatabase(dbPath)
      fs.writeFileSync(backupPath, "keep")
      expect(() => compactDatabase(dbPath, { apply: true, backupPath })).toThrow(/Backup path already exists/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("fails fast when another connection holds a write transaction", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-db-maint-lock-"))
    const dbPath = path.join(dir, "kilo.db")
    seedDatabase(dbPath)
    const locker = new SQLite(dbPath, { readwrite: true })
    try {
      locker.run("BEGIN IMMEDIATE")
      expect(() => compactDatabase(dbPath, { apply: true })).toThrow()
    } finally {
      locker.run("ROLLBACK")
      locker.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("scans 6,000 mixed events in linear time and strips oversized filediff patches without before/after", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-db-maint-linear-"))
    try {
      const dbPath = path.join(dir, "kilo.db")
      const db = new SQLite(dbPath, { create: true, readwrite: true })
      try {
        db.run("CREATE TABLE session (id text PRIMARY KEY, directory text NOT NULL, time_updated integer NOT NULL)")
        db.run("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, data text NOT NULL)")
        db.run(
          "CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL)",
        )
        db.run(
          "CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL, seq integer NOT NULL, type text NOT NULL, data text NOT NULL)",
        )
        db.run("CREATE UNIQUE INDEX event_aggregate_seq_idx ON event (aggregate_id, seq)")
        db.run("CREATE INDEX event_aggregate_type_seq_idx ON event (aggregate_id, type, seq)")

        const ins = db.query("INSERT INTO event VALUES (?, ?, ?, ?, ?)")
        db.transaction(() => {
          for (let i = 0; i < 500; i++) {
            ins.run(
              `evt_orphan_${i}`,
              "ses_1",
              i,
              "message.part.updated.1",
              JSON.stringify({
                sessionID: "ses_1",
                part: { id: `prt_orphan_${i}`, type: "tool", tool: "bash", state: { status: "running" } },
              }),
            )
          }
          for (let i = 500; i < 6000; i++) {
            ins.run(
              `evt_text_${i}`,
              "ses_1",
              i,
              "message.part.updated.1",
              JSON.stringify({
                sessionID: "ses_1",
                part: { id: `prt_text_${i}`, type: "text", text: "hello world" },
              }),
            )
          }
          // Oversized patch (>256 KiB) with NO before/after/diff
          const hugePatch = "P".repeat(300 * 1024)
          const patchPart = {
            id: "prt_bigpatch",
            type: "tool",
            tool: "edit",
            state: { status: "completed", metadata: { filediff: { file: "big.ts", patch: hugePatch } } },
          }
          ins.run(
            "evt_bigpatch",
            "ses_1",
            6000,
            "message.part.updated.1",
            JSON.stringify({ sessionID: "ses_1", part: patchPart }),
          )
          db.run("INSERT INTO part VALUES ('prt_bigpatch', 'msg_1', 'ses_1', ?)", [JSON.stringify(patchPart)])
        })()
      } finally {
        db.close()
      }

      const started = performance.now()
      const dry = compactDatabase(dbPath, { apply: false })
      const elapsedMs = performance.now() - started
      expect(dry.before.redundantRunningToolEvents).toBe(0)
      expect(dry.before.bulkyEventRows).toBe(1)
      expect(dry.before.bulkyPartRows).toBe(1)
      // Must be linear O(N), not O(N^2) (which took ~2.5s for this fixture).
      expect(elapsedMs).toBeLessThan(1000)

      const applied = compactDatabase(dbPath, { apply: true, vacuum: false })
      expect(applied.slimmedEventRows).toBe(1)
      expect(applied.slimmedPartRows).toBe(1)
      expect(applied.after.bulkyEventRows).toBe(0)
      expect(applied.after.bulkyPartRows).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("CLI arg parser rejects unknown flags and missing --db/--backup values", () => {
    expect(() => parseCompactArgs(["--aply"])).toThrow(/unknown option/)
    expect(() => parseCompactArgs(["--db"])).toThrow(/--db requires a file path/)
    expect(() => parseCompactArgs(["--db", "--apply"])).toThrow(/--db requires a file path/)
    expect(() => parseCompactArgs(["--backup"])).toThrow(/--backup requires a file path/)
    expect(parseCompactArgs(["--db", "/tmp/x.db", "--apply", "--no-vacuum", "--no-strip-parts"])).toMatchObject({
      dbPath: "/tmp/x.db",
      apply: true,
      vacuum: false,
      stripParts: false,
    })
  })
})
