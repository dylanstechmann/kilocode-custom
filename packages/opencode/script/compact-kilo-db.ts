#!/usr/bin/env bun
// kilocode_change - new file
/**
 * Safe opt-in offline maintenance & compaction helper for Kilo's SQLite database.
 *
 * Defaults to `--dry-run` (read-only inspection). Run ONLY when `kilo serve` is stopped!
 *
 * Usage:
 *   bun packages/opencode/script/compact-kilo-db.ts [--db <path>] [--apply] [--backup <path>] [--no-vacuum] [--no-strip-parts]
 */

import path from "node:path"
import os from "node:os"
import { compactDatabase } from "../src/kilocode/database-maintenance"

function defaultDbPath(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "kilo", "kilo.db")
}

function parseArgs(argv: string[]) {
  let dbPath = defaultDbPath()
  let apply = false
  let backupPath: string | undefined
  let vacuum = true
  let stripParts = true

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--apply") {
      apply = true
    } else if (arg === "--dry-run") {
      apply = false
    } else if (arg === "--no-vacuum") {
      vacuum = false
    } else if (arg === "--no-strip-parts") {
      stripParts = false
    } else if (arg === "--db" && argv[i + 1]) {
      dbPath = argv[++i]!
    } else if (arg === "--backup" && argv[i + 1]) {
      backupPath = argv[++i]!
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: bun packages/opencode/script/compact-kilo-db.ts [options]",
          "",
          "Options:",
          "  --db <path>        Path to SQLite database (default: ~/.local/share/kilo/kilo.db)",
          "  --dry-run          Inspect only without modifying the database (default)",
          "  --apply            Apply compaction mutations (stop kilo serve first!)",
          "  --backup <path>    Write a consistent VACUUM INTO backup before applying",
          "  --no-vacuum        Skip VACUUM + WAL truncate after pruning",
          "  --no-strip-parts   Keep bulky filediff/diff metadata in the part table",
        ].join("\n"),
      )
      process.exit(0)
    }
  }
  return { dbPath, apply, backupPath, vacuum, stripParts }
}

const opts = parseArgs(process.argv.slice(2))
const report = compactDatabase(opts.dbPath, {
  apply: opts.apply,
  backupPath: opts.backupPath,
  vacuum: opts.vacuum,
  stripParts: opts.stripParts,
})
console.log(JSON.stringify(report, null, 2))
