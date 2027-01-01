import assert from "node:assert/strict"
import { Window } from "happy-dom"
import type { WebviewMessage } from "../../webview-ui/src/types/messages"

const win = new Window({ url: "https://kilo.test" })
Object.defineProperty(win, "origin", { value: win.location.origin })
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
  HTMLElement: win.HTMLElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  InputEvent: win.InputEvent,
  KeyboardEvent: win.KeyboardEvent,
  MessageEvent: win.MessageEvent,
  CustomEvent: win.CustomEvent,
  MutationObserver: win.MutationObserver,
  IntersectionObserver: win.IntersectionObserver,
  ResizeObserver: win.ResizeObserver,
  customElements: win.customElements,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  getComputedStyle: win.getComputedStyle.bind(win),
})

const sent: WebviewMessage[] = []
Object.defineProperty(globalThis, "acquireVsCodeApi", {
  value: () => ({
    postMessage: (message: WebviewMessage) => sent.push(message),
    getState: () => undefined,
    setState: () => {},
  }),
})

const { createSignal } = await import("solid-js")
const { render } = await import("solid-js/web")
const { post } = await import("../../webview-ui/src/utils/webview-message")
const { VSCodeProvider } = await import("../../webview-ui/src/context/vscode")
const { DialogProvider } = await import("@kilocode/kilo-ui/context/dialog")
const { ServerProvider } = await import("../../webview-ui/src/context/server")
const { ProviderProvider } = await import("../../webview-ui/src/context/provider")
const { ConfigContext } = await import("../../webview-ui/src/context/config")
const { LanguageContext } = await import("../../webview-ui/src/context/language")
const { NotificationsProvider } = await import("../../webview-ui/src/context/notifications")
const { IndexingProvider } = await import("../../webview-ui/src/context/indexing")
const { MemoryProvider } = await import("../../webview-ui/src/context/memory")
const { SpeechToTextModelsProvider } = await import("../../webview-ui/src/context/speech-to-text-models")
const { SessionContext } = await import("../../webview-ui/src/context/session")
const { mockSessionValue } = await import("../../webview-ui/src/stories/StoryProviders")
const { PromptInput } = await import("../../webview-ui/src/components/chat/PromptInput")

const [currentID] = createSignal<string | undefined>("ses_main")
const [submitting] = createSignal(false)
const [status] = createSignal<"idle" | "busy">("idle")
const commands: unknown[][] = []
const messages: unknown[][] = []
const selected = { providerID: "kilo", modelID: "anthropic/claude-sonnet-4-6" }
const agentChanges: unknown[][] = []
const modelChanges: unknown[][] = []
const variantChanges: unknown[][] = []

const session = {
  ...mockSessionValue({ id: "ses_main", status: "idle" }),
  currentSessionID: currentID,
  submitting,
  status,
  selected: () => selected,
  modelForAgent: () => selected,
  sendCommand: (...args: unknown[]) => {
    commands.push(args)
    return true
  },
  sendMessage: (...args: unknown[]) => {
    messages.push(args)
    return true
  },
  selectAgent: (...args: unknown[]) => agentChanges.push(args),
  selectModel: (...args: unknown[]) => modelChanges.push(args),
  selectVariant: (...args: unknown[]) => variantChanges.push(args),
}

const config = {
  config: () => ({ model: "kilo/anthropic/claude-sonnet-4-6" }),
  globalConfig: () => ({}),
  globalDraft: () => ({}),
  projectConfig: () => ({}),
  collections: () => ({}),
  settings: () => ({}),
  shortcuts: () => ({ bindings: {}, selection: false }),
  features: () => ({ indexing: false, sandboxControls: false, backgroundSubagents: false, speechToText: false }),
  loading: () => false,
  isDirty: () => false,
  saving: () => false,
  saveError: () => null,
  updateConfig: () => {},
  updateGlobalConfig: () => {},
  updateProjectConfig: () => {},
  updateSetting: () => {},
  applySetting: () => {},
  saveConfig: () => {},
  discardConfig: () => {},
}
const language = {
  locale: () => "en",
  setLocale: () => {},
  userOverride: () => "",
  t: (key: string) => key,
}

const root = document.createElement("div")
document.body.appendChild(root)

const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
  await win.happyDOM.waitUntilComplete()
}
const input = () => {
  const el = root.querySelector<HTMLTextAreaElement>("textarea.prompt-input")
  assert.ok(el)
  return el
}
const type = async (value: string) => {
  input().value = value
  input().dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event)
  await settle()
}
const submit = async () => {
  input().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event)
  await settle()
}
const btwMessages = () =>
  sent.filter((message): message is Extract<WebviewMessage, { type: "sendBtw" }> => message.type === "sendBtw")

try {
  const dispose = render(
    () => (
      <VSCodeProvider>
        <DialogProvider>
          <ServerProvider>
            <ProviderProvider>
              <ConfigContext.Provider value={config as never}>
                <LanguageContext.Provider value={language as never}>
                  <NotificationsProvider>
                    <SessionContext.Provider value={session as never}>
                      <IndexingProvider>
                        <MemoryProvider>
                          <SpeechToTextModelsProvider>
                            <PromptInput />
                          </SpeechToTextModelsProvider>
                        </MemoryProvider>
                      </IndexingProvider>
                    </SessionContext.Provider>
                  </NotificationsProvider>
                </LanguageContext.Provider>
              </ConfigContext.Provider>
            </ProviderProvider>
          </ServerProvider>
        </DialogProvider>
      </VSCodeProvider>
    ),
    root,
  )
  await settle()
  post({ type: "ready", serverInfo: { port: 1 } })
  post({ type: "connectionState", state: "connected" })
  await settle()

  // Empty /btw: posts empty text and clears the composer.
  sent.length = 0
  await type("/btw")
  await submit()
  assert.deepEqual(btwMessages(), [{ type: "sendBtw", sessionID: "ses_main", text: "" }])
  assert.equal(input().value, "")
  assert.equal(commands.length, 0)
  assert.equal(messages.length, 0)
  assert.equal(agentChanges.length, 0)
  assert.equal(modelChanges.length, 0)
  assert.equal(variantChanges.length, 0)
  assert.equal(submitting(), false)
  assert.equal(currentID(), "ses_main")
  assert.equal(
    sent.some((message) => message.type === "sendCommand" || message.type === "sendMessage"),
    false,
  )

  // Selected command object named "btw" and raw literal both post the question.
  post({ type: "commandsLoaded", commands: [{ name: "btw", description: "Side question", hints: [] }] })
  await settle()
  sent.length = 0
  await type("/btw what changed?")
  await submit()
  assert.deepEqual(btwMessages(), [{ type: "sendBtw", sessionID: "ses_main", text: "what changed?" }])
  assert.equal(input().value, "")
  assert.equal(commands.length, 0)
  assert.equal(messages.length, 0)
  assert.equal(submitting(), false)

  // Newline separator still works.
  sent.length = 0
  await type("/btw\nwhy?")
  await submit()
  assert.deepEqual(btwMessages(), [{ type: "sendBtw", sessionID: "ses_main", text: "why?" }])

  // /btwfoo is not intercepted: it follows the normal sendMessage path.
  sent.length = 0
  await type("/btwfoo literal")
  await submit()
  assert.equal(btwMessages().length, 0)
  assert.equal(messages.length, 1)
  assert.equal(commands.length, 0)
  assert.equal(String(messages[0]?.[0]), "/btwfoo literal")
  assert.equal(agentChanges.length, 0)
  assert.equal(modelChanges.length, 0)
  assert.equal(submitting(), false)

  dispose()
} finally {
  root.remove()
}
