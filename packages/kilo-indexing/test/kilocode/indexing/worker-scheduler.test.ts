import { afterEach, describe, expect, test } from "bun:test"
import {
  ScanScheduler,
  MAX_CONCURRENT_SCANS,
  MAX_CONCURRENT_FS_WALKS,
  type ScanTicket,
} from "../../../src/indexing/shared/worker-scheduler"

const tickets: ScanTicket[] = []
const releases: Array<() => void> = []

function track(ticket: ScanTicket): ScanTicket {
  tickets.push(ticket)
  void ticket.ready.then((release) => {
    if (release) releases.push(release)
  })
  return ticket
}

afterEach(async () => {
  // Cancel whatever is still queued, then release whatever was granted, until the scheduler is idle.
  for (let round = 0; round < 10; round += 1) {
    for (const ticket of tickets.splice(0)) ticket.cancel()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const release of releases.splice(0)) release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const { active, queued } = ScanScheduler.snapshot()
    if (active === 0 && queued === 0) return
  }
})

describe("ScanScheduler", () => {
  test("caps concurrent scans, queues the rest in order, and reports how many are ahead", async () => {
    const ahead: number[][] = [[], [], [], []]
    const list = ahead.map((seen, index) => track(ScanScheduler.acquireScan(`dir-${index}`, (value) => seen.push(value))))

    expect(MAX_CONCURRENT_SCANS).toBe(2)
    expect(ScanScheduler.snapshot()).toEqual({ active: 2, queued: 2 })
    expect(ahead[2]!.at(-1)).toBe(2)
    expect(ahead[3]!.at(-1)).toBe(3)

    const first = await list[0]!.ready
    expect(first).toBeFunction()

    let thirdGranted = false
    void list[2]!.ready.then(() => {
      thirdGranted = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(thirdGranted).toBe(false)

    first!()
    first!() // releasing twice must not free an extra slot
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(thirdGranted).toBe(true)
    expect(ScanScheduler.snapshot()).toEqual({ active: 2, queued: 1 })
  })

  test("cancelling a queued scan resolves null and frees its place", async () => {
    track(ScanScheduler.acquireScan("a"))
    track(ScanScheduler.acquireScan("b"))
    const queued = ScanScheduler.acquireScan("c")
    expect(ScanScheduler.snapshot()).toEqual({ active: 2, queued: 1 })

    queued.cancel()
    expect(await queued.ready).toBeNull()
    expect(ScanScheduler.snapshot().queued).toBe(0)
  })

  test("global parse and embedding limiters run every task and bound concurrency", async () => {
    let running = 0
    let peak = 0
    const work = () =>
      ScanScheduler.parse(async () => {
        running += 1
        peak = Math.max(peak, running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running -= 1
        return 1
      })
    const results = await Promise.all(Array.from({ length: 40 }, work))
    expect(results.reduce((sum, value) => sum + value, 0)).toBe(40)
    expect(peak).toBeLessThanOrEqual(8)
    expect(await ScanScheduler.embed(async () => "ok")).toBe("ok")
  })

  test("fsWalk limiter paces concurrent filesystem walks across initializing units", async () => {
    let running = 0
    let peak = 0
    const work = () =>
      ScanScheduler.fsWalk(async () => {
        running += 1
        peak = Math.max(peak, running)
        await new Promise((resolve) => setTimeout(resolve, 10))
        running -= 1
        return 1
      })
    const results = await Promise.all(Array.from({ length: 12 }, work))
    expect(results.reduce((sum, value) => sum + value, 0)).toBe(12)
    expect(MAX_CONCURRENT_FS_WALKS).toBe(2)
    expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_FS_WALKS)
  })
})
