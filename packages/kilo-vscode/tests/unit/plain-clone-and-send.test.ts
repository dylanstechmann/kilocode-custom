import { describe, expect, it } from "bun:test"
import { unlinkSync } from "node:fs"
import path from "node:path"
import { build } from "esbuild"
import { plainClone } from "../../webview-ui/src/utils/plain-clone"

describe("plainClone and V8 structuredClone safety for postMessage", () => {
  it("clones primitives, nested objects, arrays, null-proto objects, cycles, and preserves binary values", () => {
    expect(plainClone(null)).toBeNull()
    expect(plainClone(undefined)).toBeUndefined()
    expect(plainClone(42)).toBe(42)
    expect(plainClone("hello")).toBe("hello")

    const nullProto = Object.assign(Object.create(null), { a: 1, nested: [2, 3] })
    const clonedNullProto = plainClone(nullProto)
    expect(clonedNullProto).toEqual({ a: 1, nested: [2, 3] })
    expect(Object.getPrototypeOf(clonedNullProto)).toBe(Object.prototype)

    const bytes = new Uint8Array([1, 2, 3])
    const date = new Date("2026-12-14T00:00:00Z")
    const regex = /kilo/gi
    const payload = { bytes, date, regex, map: new Map([["k", { v: 1 }]]), set: new Set([{ s: 2 }]) }
    const cloned = plainClone(payload)
    expect(cloned.bytes).toBe(bytes)
    expect(cloned.date).toEqual(date)
    expect(cloned.date).not.toBe(date)
    expect(cloned.regex).toEqual(regex)
    expect(cloned.map.get("k")).toEqual({ v: 1 })
    expect([...cloned.set]).toEqual([{ s: 2 }])

    const cyclic: Record<string, unknown> = { name: "loop" }
    cyclic.self = cyclic
    const clonedCycle = plainClone(cyclic)
    expect(clonedCycle.name).toBe("loop")
    expect(clonedCycle.self).toBe(clonedCycle)

    const proxied = new Proxy({ nested: new Proxy([1, 2], {}) }, {})
    const unproxied = plainClone(proxied)
    expect(unproxied).toEqual({ nested: [1, 2] })
    expect(unproxied).not.toBe(proxied)
  })

  it("strips SolidJS browser store proxies so V8 structuredClone succeeds for scoped overrides, move(), and getVSCodeAPI()", async () => {
    const root = path.resolve(import.meta.dir, "../..")
    const webview = path.join(root, "webview-ui")
    const solid = path.dirname(Bun.resolveSync("solid-js/package.json", webview))
    const aliases: Record<string, string> = {
      "solid-js": path.join(solid, "dist/solid.js"),
      "solid-js/web": path.join(solid, "web/dist/web.js"),
      "solid-js/store": path.join(solid, "store/dist/store.js"),
    }

    const script = `
import assert from "node:assert/strict"
import { createStore } from "solid-js/store"
import { createSessionScopedOverrides } from "./webview-ui/src/context/session-scoped-overrides.ts"
import { getVSCodeAPI } from "./webview-ui/src/context/vscode.tsx"
import { plainClone } from "./webview-ui/src/utils/plain-clone.ts"

const posted = []
let savedState
globalThis.acquireVsCodeApi = () => ({
  postMessage: (msg) => {
    posted.push(structuredClone(msg))
  },
  getState: () => savedState,
  setState: (state) => {
    savedState = structuredClone(state)
  },
})

const [store, setStore] = createStore({
  sessions: {},
  indexingSelections: {},
  subagentSelections: {},
  tabSettingsSelections: {},
})

const api = getVSCodeAPI()
const scoped = createSessionScopedOverrides({
  store,
  setStore,
  currentSessionID: () => undefined,
  isDraftScope: (id) => id === "__composer__" || id.startsWith("sidebar-pending:"),
  postMessage: (msg) => api.postMessage(msg),
})

// 1. Set all three scoped overrides on a draft tab
const draft = "sidebar-pending:tab-1"
scoped.setSessionIndexing({ enabled: true, includePaths: ["packages/kilo-vscode"], model: "openai/text-embedding-3-small" }, draft)
scoped.selectSubagentModel("openrouter", "anthropic/claude-sonnet-4", draft)
scoped.setTabSettings({ config: { compaction: { auto: true, threshold_percent: 75 } }, settings: { fontSize: 14 } }, draft)

// Prove raw browser store proxies WOULD fail V8 structuredClone without plainClone
assert.throws(() => structuredClone({ raw: store.indexingSelections[draft] }), /DataCloneError|could not be cloned/)
assert.throws(() => structuredClone({ raw: store.subagentSelections[draft] }), /DataCloneError|could not be cloned/)
assert.throws(() => structuredClone({ raw: store.tabSettingsSelections[draft] }), /DataCloneError|could not be cloned/)

// 2. Request getters must return V8 structured-cloneable plain objects
const sendPayload = {
  type: "sendMessage",
  text: "hello",
  draftID: draft,
  indexingOverride: scoped.indexingRequest(draft),
  subagentModel: scoped.subagentRequest(draft),
  tabSettings: scoped.tabSettingsRequest(draft),
}
const clonedSend = structuredClone(sendPayload)
assert.deepEqual(clonedSend.indexingOverride, {
  enabled: true,
  includePaths: ["packages/kilo-vscode"],
  model: "openai/text-embedding-3-small",
})
assert.deepEqual(clonedSend.subagentModel, { providerID: "openrouter", modelID: "anthropic/claude-sonnet-4" })
assert.deepEqual(clonedSend.tabSettings, {
  config: { compaction: { auto: true, threshold_percent: 75 } },
  settings: { fontSize: 14 },
})

// 3. Even passing raw store proxies through getVSCodeAPI().postMessage / setState must succeed in V8
api.postMessage({
  type: "requestIndexingStatus",
  draftKey: draft,
  indexingOverride: store.indexingSelections[draft],
})
api.setState({ tabSettings: store.tabSettingsSelections[draft] })
assert.equal(posted.at(-1).type, "requestIndexingStatus")
assert.deepEqual(savedState, {
  tabSettings: { config: { compaction: { auto: true, threshold_percent: 75 } }, settings: { fontSize: 14 } },
})

// 4. move(from, to) must delete from-keys in SolidJS browser store and preserve cloneable data on to-key
scoped.move(draft, "ses_1")
assert.equal(Object.hasOwn(store.indexingSelections, draft), false)
assert.equal(Object.hasOwn(store.subagentSelections, draft), false)
assert.equal(Object.hasOwn(store.tabSettingsSelections, draft), false)
assert.deepEqual(structuredClone(scoped.indexingRequest("ses_1")), clonedSend.indexingOverride)
assert.deepEqual(structuredClone(scoped.subagentRequest("ses_1")), clonedSend.subagentModel)
assert.deepEqual(structuredClone(scoped.tabSettingsRequest("ses_1")), clonedSend.tabSettings)

// move(id, id) must be a no-op and not erase the entry
scoped.move("ses_1", "ses_1")
assert.deepEqual(scoped.subagentRequest("ses_1"), { providerID: "openrouter", modelID: "anthropic/claude-sonnet-4" })

// 5. Updating a remote session with values derived from store proxies must post cleanly in V8
const derivedFromProxy = {
  config: { ...store.tabSettingsSelections["ses_1"].config, model: "openrouter/anthropic/claude-sonnet-4" },
  settings: store.tabSettingsSelections["ses_1"].settings,
}
scoped.setTabSettings(derivedFromProxy, "ses_1")
assert.equal(posted.at(-1).type, "setSessionTabSettings")
assert.equal(posted.at(-1).sessionID, "ses_1")
assert.deepEqual(posted.at(-1).tabSettings, {
  config: { compaction: { auto: true, threshold_percent: 75 }, model: "openrouter/anthropic/claude-sonnet-4" },
  settings: { fontSize: 14 },
})

// 6. plainClone does not mutate source store
assert.deepEqual(plainClone(store.tabSettingsSelections["ses_1"]), posted.at(-1).tabSettings)
`
    const tmpEntry = path.join(root, `.v8-clone-test-${crypto.randomUUID()}.ts`)
    const tmpOut = path.join(root, `.v8-clone-test-${crypto.randomUUID()}.mjs`)
    await Bun.write(tmpEntry, script)
    try {
      await build({
        entryPoints: [tmpEntry],
        bundle: true,
        conditions: ["browser"],
        format: "esm",
        logLevel: "silent",
        platform: "node",
        target: "es2022",
        outfile: tmpOut,
        plugins: [
          {
            name: "solid-browser",
            setup(ctx) {
              ctx.onResolve({ filter: /^solid-js(\/web|\/store)?$/ }, (args) => ({ path: aliases[args.path] }))
            },
          },
        ],
      })
      const child = Bun.spawnSync(["node", tmpOut], { cwd: root, stdout: "pipe", stderr: "pipe" })
      expect(child.exitCode, child.stdout.toString() + child.stderr.toString()).toBe(0)
    } finally {
      try {
        unlinkSync(tmpEntry)
      } catch {}
      try {
        unlinkSync(tmpOut)
      } catch {}
    }
  }, 30_000)
})
