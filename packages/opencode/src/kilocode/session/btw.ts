import { Cause, Effect, Scope } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { NamedError } from "@opencode-ai/core/util/error"
import type { EventV2 } from "@opencode-ai/core/event"
import { Command } from "@/command"
import { InstanceState } from "@/effect/instance-state"
import { Provider } from "@/provider/provider"
import { Notice } from "@/kilocode/session/notice"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import type { CommandInput, PromptInput } from "@/session/prompt"

export namespace Btw {
  const limit = 60
  export const usage = "Usage: /btw <question>"

  export function title(question: string) {
    return `BTW: ${Array.from(question.trim().replace(/\s+/g, " ")).slice(0, limit).join("")}`
  }

  // The fork is a side session, so it keeps every source metadata key except the native
  // goal it branched from: hydrating that goal on the fork would resurface the source's
  // run there. `kilo.btw` marks the fork so clients can tell side sessions apart.
  export function metadata(metadata?: Record<string, unknown>) {
    const { ["kilo.goal"]: _goal, ...rest } = metadata ?? {}
    return { ...rest, "kilo.btw": true }
  }

  export function side(question: string) {
    return [
      "You are answering a side question (/btw) branched from the main conversation.",
      "Answer it concisely and accurately, grounded in the forked conversation and read-only evidence.",
      "You are in read-only ask mode: inspect files or search when useful, cite exact file paths/lines or URLs you checked, and do not edit, write, or run mutating commands.",
      "After answering, end with one short line reminding the user where the main task left off and that you are ready to resume it.",
      "",
      "Side question:",
      question,
    ].join("\n")
  }

  type Target = ReturnType<typeof Provider.parseModel> & { variant?: string }

  export function make(ops: {
    sessions: Pick<Session.Interface, "fork" | "get" | "setMetadata" | "setTitle" | "remove">
    events: Pick<EventV2.Interface, "publish">
    prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, unknown>
    scope: Scope.Scope
  }) {
    function report(cause: Cause.Cause<unknown>, sessionID?: SessionID) {
      return Effect.gen(function* () {
        if (Cause.hasInterruptsOnly(cause)) return
        const error = Cause.squash(cause)
        yield* Effect.logError("btw failed", { sessionID, cause })
        yield* ops.events.publish(Session.Event.Error, {
          ...(sessionID ? { sessionID } : {}),
          error: new NamedError.Unknown({
            message: error instanceof Error ? error.message : Cause.pretty(cause),
          }).toObject(),
        })
      })
    }

    function run(input: CommandInput, question: string, model: Target) {
      return Effect.gen(function* () {
        const fork = yield* ops.sessions.fork({ sessionID: input.sessionID })
        yield* Effect.gen(function* () {
          yield* ops.sessions.setMetadata({
            sessionID: fork.id,
            metadata: metadata(fork.metadata),
          })
          yield* ops.sessions.setTitle({ sessionID: fork.id, title: title(question) })
          yield* ops.prompt({
            sessionID: fork.id,
            agent: "ask",
            model: { providerID: model.providerID, modelID: model.modelID },
            variant: model.variant,
            parts: [{ type: "text", text: side(question) }],
          })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* ops.sessions
                .remove(fork.id)
                .pipe(
                  Effect.catchCause((cleanup) =>
                    Effect.logWarning("btw orphan fork cleanup failed", { sessionID: fork.id, cause: cleanup }),
                  ),
                )
              yield* report(cause, fork.id)
            }),
          ),
        )
      }).pipe(
        Effect.catchCause((cause) => report(cause)),
        Effect.forkIn(ops.scope, { startImmediately: true }),
      )
    }

    const command = Effect.fn("Btw.command")(function* (input: CommandInput) {
      const question = input.arguments.trim()
      const session = yield* ops.sessions.get(input.sessionID).pipe(Effect.orDie)
      const ctx = yield* InstanceState.context
      const model: Target = input.model
        ? { ...Provider.parseModel(input.model), variant: input.variant }
        : session.model
          ? {
              providerID: session.model.providerID,
              modelID: session.model.id,
              variant: input.variant ?? session.model.variant,
            }
          : { ...Provider.parseModel("local/btw"), variant: input.variant }
      const info = Notice.assistant({
        sessionID: input.sessionID,
        parentID: input.messageID ?? MessageID.ascending(),
        agent: "ask",
        model,
        path: { cwd: ctx.directory, root: ctx.worktree },
        time: Date.now(),
      })
      const part = Notice.text({
        sessionID: input.sessionID,
        messageID: info.id,
        text: question ? `BTW started in a separate forked session: ${title(question)}` : usage,
      })
      if (question) yield* run(input, question, model)
      yield* ops.events.publish(Command.Event.Executed, {
        name: "btw",
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: info.id,
      })
      return { info, parts: [part] }
    })

    return { command }
  }
}
