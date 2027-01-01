import path from "path"
import { expect, spyOn, test } from "bun:test"
import { Effect, Fiber, Stream } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Agent } from "@/agent/agent"
import * as MCP from "@/mcp"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { Question } from "@/question"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionStatus } from "@/session/status"
import { SessionRunState } from "@/session/run-state"
import { Btw } from "@/kilocode/session/btw"
import { SessionDrain } from "@/kilocode/session/drain"
import { GoalState } from "@/kilocode/session/goal/state"
import { Wakeup } from "@/kilocode/wakeup"
import { TestInstance } from "../../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../../lib/effect"
import { reply, TestLLMServer } from "../../lib/llm-server"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      SessionPrompt.node,
      Session.node,
      SessionProjector.node,
      SessionStatus.node,
      SessionRunState.node,
      SessionDrain.node,
      Agent.node,
      MCP.node,
      BackgroundJob.node,
      Command.node,
      EventV2Bridge.node,
      Permission.node,
      Question.node,
      FSUtil.node,
      Wakeup.node,
      LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] }),
    ]),
  ),
)

const objective = "Improve the validation workflow"
const retained = { review: { branch: "feature" } }
const question = "What does the validation workflow test?"

const setup = Effect.fnUntraced(function* () {
  const llm = yield* TestLLMServer
  const fs = yield* FSUtil.Service
  const instance = yield* TestInstance
  const model = {
    name: "Test Model",
    tool_call: true,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 100000, output: 10000 },
  }
  yield* fs.writeWithDirs(
    path.join(instance.directory, "opencode.json"),
    JSON.stringify({
      model: "test/test-model",
      small_model: "test/test-model",
      enabled_providers: ["test"],
      formatter: false,
      lsp: false,
      provider: {
        test: {
          name: "Test",
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test-key", baseURL: llm.url },
          models: { "test-model": model },
        },
      },
    }),
  )
  const sessions = yield* Session.Service
  const prompt = yield* SessionPrompt.Service
  const status = yield* SessionStatus.Service
  const events = yield* EventV2Bridge.Service
  const session = yield* sessions.create({ title: "BTW source", metadata: retained })
  const goal = (args: string) =>
    awaitWithTimeout(
      prompt.command({
        sessionID: session.id,
        command: "goal",
        arguments: args,
        agent: "code",
        model: "test/test-model",
      }),
      "goal command waited for autonomous work",
      "10 seconds",
    )
  const btw = (args: string) =>
    awaitWithTimeout(
      prompt.command({
        sessionID: session.id,
        command: "btw",
        arguments: args,
        agent: "code",
        model: "test/test-model",
      }),
      "btw command blocked on the source turn",
      "10 seconds",
    )
  const metadata = sessions.get(session.id).pipe(Effect.map((value) => value.metadata))
  const wait = (count: number) => awaitWithTimeout(llm.wait(count), "model request did not arrive", "15 seconds")
  return { llm, sessions, prompt, status, events, session, goal, btw, metadata, wait }
})

it.instance(
  "forks a read-only side session while a goal keeps a busy source turn running",
  Effect.gen(function* () {
    const run = yield* setup()
    const gate = Promise.withResolvers<void>()
    yield* run.llm.push(
      reply().wait(gate.promise).text("Main goal still working").stop(),
      reply().text("Side answer from forked context").stop(),
    )
    yield* run.goal(objective)
    yield* run.wait(1)
    expect((yield* run.status.get(run.session.id)).type).toBe("busy")
    const goalBefore = GoalState.read(yield* run.metadata)
    expect(goalBefore).toMatchObject({ text: objective, active: true, status: "active" })
    const sourceBefore = yield* run.sessions.messages({ sessionID: run.session.id })

    const result = yield* run.btw(question)
    expect(result.info.role).toBe("assistant")
    expect(result.info.agent).toBe("ask")
    expect(result.info.sessionID).toBe(run.session.id)
    const notice = result.parts.find((part) => part.type === "text")
    expect(notice?.type === "text" && notice.text).toContain("BTW started in a separate forked session")

    expect(GoalState.read(yield* run.metadata)).toEqual(goalBefore)
    expect((yield* run.status.get(run.session.id)).type).toBe("busy")

    const fork = yield* pollWithTimeout(
      run.sessions.list().pipe(Effect.map((list) => list.find((item) => item.metadata?.["kilo.btw"]))),
      "btw fork was not created",
    )
    expect(fork.parentID).toBeUndefined()
    expect(fork.title).toBe(`BTW: ${question}`)
    expect(fork.metadata?.["kilo.btw"]).toBe(true)
    expect(fork.metadata?.["kilo.goal"]).toBeUndefined()
    expect(fork.metadata?.review).toEqual(retained.review)

    yield* run.wait(2)
    const hits = yield* run.llm.hits
    expect(hits).toHaveLength(2)
    const sideRequest = JSON.stringify(hits[1].body.messages)
    expect(sideRequest).toContain("Side question:")
    expect(sideRequest).toContain(question)
    expect(sideRequest).toContain("ready to resume it")

    const answer = yield* pollWithTimeout(
      run.sessions.messages({ sessionID: fork.id }).pipe(
        Effect.map((messages) => {
          const last = messages.at(-1)
          if (last?.info.role !== "assistant") return undefined
          return last.parts.some(
            (part) => part.type === "text" && part.text.includes("Side answer from forked context"),
          )
            ? last
            : undefined
        }),
      ),
      "side answer was not recorded on the fork",
    )
    expect(answer.info.sessionID).toBe(fork.id)
    expect((yield* run.sessions.messages({ sessionID: run.session.id })).map((m) => m.info.id)).toEqual(
      sourceBefore.map((m) => m.info.id),
    )
    expect(GoalState.read(yield* run.metadata)).toEqual(goalBefore)
    expect(yield* run.llm.hits).toHaveLength(2)

    gate.resolve()
    yield* run.prompt.cancel(run.session.id)
  }),
  30_000,
)

it.instance(
  "returns usage for an empty /btw without forking or calling the model",
  Effect.gen(function* () {
    const run = yield* setup()
    const before = yield* run.sessions.list()
    const result = yield* run.btw("   \n  ")
    const notice = result.parts.find((part) => part.type === "text")
    expect(notice?.type === "text" && notice.text).toBe("Usage: /btw <question>")
    expect(yield* run.sessions.list()).toHaveLength(before.length)
    expect(yield* run.llm.hits).toHaveLength(0)
    expect(yield* run.sessions.messages({ sessionID: run.session.id })).toHaveLength(0)
    expect(yield* run.metadata).toEqual(retained)
  }),
  30_000,
)

it.instance(
  "publishes a session error when the side fork fails without touching an active goal",
  Effect.gen(function* () {
    const run = yield* setup()
    const gate = Promise.withResolvers<void>()
    yield* run.llm.push(reply().wait(gate.promise).text("Main goal still working").stop())
    yield* run.goal(objective)
    yield* run.wait(1)
    const goalBefore = GoalState.read(yield* run.metadata)
    const feedback = yield* run.events.subscribe(Session.Event.Error).pipe(
      Stream.filter((event) => JSON.stringify(event.data.error).includes("fork failed")),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    )
    const stub = spyOn(run.sessions, "fork").mockImplementation(() => Effect.die(new Error("fork failed")))
    yield* Effect.addFinalizer(() => Effect.sync(() => stub.mockRestore()))

    const result = yield* run.btw(question)
    const notice = result.parts.find((part) => part.type === "text")
    expect(notice?.type === "text" && notice.text).toContain("BTW started in a separate forked session")

    const errors = yield* awaitWithTimeout(Fiber.join(feedback), "btw fork failure was not published")
    expect(errors.at(0)?.data.sessionID).toBeUndefined()
    expect(errors.at(0)?.data.error).toMatchObject({
      name: "UnknownError",
      data: { message: expect.stringContaining("fork failed") },
    })
    expect(GoalState.read(yield* run.metadata)).toEqual(goalBefore)
    expect((yield* run.status.get(run.session.id)).type).toBe("busy")
    gate.resolve()
    yield* run.prompt.cancel(run.session.id)
  }),
  30_000,
)

test("title truncation does not split a surrogate pair", () => {
  const title = Btw.title(`${"a".repeat(59)}😀tail`)
  expect(title).toBe(`BTW: ${"a".repeat(59)}😀`)
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(title)).toBe(false)
})

it.instance(
  "removes the fork when a post-fork step fails without touching an active goal",
  Effect.gen(function* () {
    const run = yield* setup()
    const gate = Promise.withResolvers<void>()
    yield* run.llm.push(reply().wait(gate.promise).text("Main goal still working").stop())
    yield* run.goal(objective)
    yield* run.wait(1)
    const goalBefore = GoalState.read(yield* run.metadata)
    const feedback = yield* run.events.subscribe(Session.Event.Error).pipe(
      Stream.filter((event) => JSON.stringify(event.data.error).includes("title failed")),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    )
    const stub = spyOn(run.sessions, "setTitle").mockImplementation(() => Effect.die(new Error("title failed")))
    yield* Effect.addFinalizer(() => Effect.sync(() => stub.mockRestore()))

    const result = yield* run.btw(question)
    const notice = result.parts.find((part) => part.type === "text")
    expect(notice?.type === "text" && notice.text).toContain("BTW started in a separate forked session")

    const errors = yield* awaitWithTimeout(Fiber.join(feedback), "btw post-fork failure was not published")
    const forkID = errors.at(0)?.data.sessionID
    expect(typeof forkID).toBe("string")
    expect(errors.at(0)?.data.error).toMatchObject({
      name: "UnknownError",
      data: { message: expect.stringContaining("title failed") },
    })
    const list = yield* run.sessions.list()
    expect(list.some((item) => item.id === forkID)).toBe(false)
    expect(GoalState.read(yield* run.metadata)).toEqual(goalBefore)
    expect((yield* run.status.get(run.session.id)).type).toBe("busy")
    gate.resolve()
    yield* run.prompt.cancel(run.session.id)
  }),
  30_000,
)
