import fs from "node:fs"
import path from "path"
import type { FSUtil } from "@opencode-ai/core/fs-util"
import { Effect } from "effect"

export namespace KilocodeGlobalConfigStamp {
  const files = ["config.json", "kilo.json", "kilo.jsonc", "opencode.json", "opencode.jsonc", "config"]

  // Lightweight stat-based stamp (inode + size + nanosecond mtime/ctime) avoids reading and
  // JSON-stringifying all 6 global config files from disk on every Config.get() / Config.getGlobal().
  export const read = Effect.fnUntraced(function* (_fs: Pick<FSUtil.Interface, "readFileStringSafe">, dir: string) {
    return yield* Effect.sync(() => {
      const parts = new Array<string>(files.length)
      for (let i = 0; i < files.length; i++) {
        const source = path.join(dir, files[i]!)
        try {
          const st = fs.statSync(source, { bigint: true })
          parts[i] = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
        } catch {
          parts[i] = "-"
        }
      }
      return parts.join("|")
    })
  })
}
