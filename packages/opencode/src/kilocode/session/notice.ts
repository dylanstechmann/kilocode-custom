import { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID, PartID, SessionID } from "@/session/schema"

// Built-in slash commands (`/goal`, `/btw`) answer with a synthetic assistant notice that
// is not produced by a model. `Goal` and `Btw` build the same message for it, so the shape
// lives here instead of being copied per command.
export namespace Notice {
  type Model = {
    providerID: SessionV1.Assistant["providerID"]
    modelID: SessionV1.Assistant["modelID"]
    variant?: string
  }

  export function assistant(input: {
    sessionID: SessionID
    parentID: MessageID
    agent: string
    model: Model
    path: { cwd: string; root: string }
    time: number
  }): SessionV1.Assistant {
    return {
      id: MessageID.ascending(),
      sessionID: input.sessionID,
      parentID: input.parentID,
      role: "assistant",
      mode: input.agent,
      agent: input.agent,
      providerID: input.model.providerID,
      modelID: input.model.modelID,
      variant: input.model.variant,
      path: input.path,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: input.time, completed: input.time },
      finish: "stop",
    }
  }

  export function text(input: { sessionID: SessionID; messageID: MessageID; text: string }): SessionV1.TextPart {
    return {
      id: PartID.ascending(),
      messageID: input.messageID,
      sessionID: input.sessionID,
      type: "text",
      text: input.text,
    }
  }
}
