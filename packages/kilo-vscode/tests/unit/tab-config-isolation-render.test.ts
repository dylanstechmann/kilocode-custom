import { it } from "bun:test"
import { fixture } from "../fixtures/run"

it(
  "isolates TabConfigProvider without LocalTabsProvider and switches sidebar Tab Settings cleanly via SessionTabStrip",
  () => fixture("tab-config-isolation"),
  120_000,
)
