import { Effect } from "effect"
import type { Database } from "../database/database"

type Db = Database.Interface["db"]

const SESSION_INDEXES = [
  "CREATE INDEX IF NOT EXISTS `session_time_updated_id_idx` ON `session` (`time_updated` DESC, `id` DESC)",
  "CREATE INDEX IF NOT EXISTS `session_directory_time_updated_idx` ON `session` (`directory`, `time_updated` DESC)",
]

export function ensure(db: Db) {
  const load = db.all<{ name: string }>("PRAGMA table_info('session_context_epoch')")
  const ready = (rows: { name: string }[]) => {
    const names = new Set(rows.map((row) => row.name))
    return ["agent", "replacement_seq", "revision"].every((name) => names.has(name))
  }
  const ensureIndexes = Effect.forEach(SESSION_INDEXES, (stmt) => db.run(stmt).pipe(Effect.ignore), {
    discard: true,
  })
  return load.pipe(
    Effect.flatMap((rows) => {
      if (ready(rows)) return ensureIndexes
      return db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              const current = yield* tx.all<{ name: string }>("PRAGMA table_info('session_context_epoch')")
              const names = new Set(current.map((row) => row.name))

              if (!names.has("agent"))
                yield* tx.run("ALTER TABLE `session_context_epoch` ADD `agent` text DEFAULT 'build' NOT NULL")
              if (!names.has("replacement_seq"))
                yield* tx.run("ALTER TABLE `session_context_epoch` ADD `replacement_seq` integer")
              if (!names.has("revision"))
                yield* tx.run("ALTER TABLE `session_context_epoch` ADD `revision` integer DEFAULT 0 NOT NULL")
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.andThen(ensureIndexes))
    }),
  )
}
