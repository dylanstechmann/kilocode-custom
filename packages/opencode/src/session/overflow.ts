import type { Config } from "@/config/config"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import type { MessageV2 } from "./message-v2"
import { KiloSessionOverflow } from "@/kilocode/session/overflow" // kilocode_change

const COMPACTION_BUFFER = 20_000

export function usable(input: { cfg: ConfigV1.Info; model: Provider.Model; outputTokenMax?: number }) {
  const modelContext = input.model.limit.context
  const context = KiloSessionOverflow.effectiveContext(input) // kilocode_change
  if (context === 0) return 0

  const effectiveContext = modelContext > 0 ? Math.min(modelContext, context) : context // kilocode_change
  const maxOut = ProviderTransform.maxOutputTokens(input.model, input.outputTokenMax)
  const reserved = input.cfg.compaction?.reserved ?? Math.min(COMPACTION_BUFFER, maxOut)
  if (input.model.limit.input) {
    const effectiveInput =
      modelContext > 0 ? Math.min(input.model.limit.input, effectiveContext) : input.model.limit.input
    return Math.max(0, effectiveInput - reserved)
  }
  // When a custom model lacks a declared output limit and has a small explicit context_window,
  // avoid letting the default 32k output ceiling wipe out the entire usable budget.
  const outputReserve =
    input.model.limit.output === 0 && maxOut >= effectiveContext
      ? Math.min(COMPACTION_BUFFER, Math.floor(effectiveContext * 0.25))
      : maxOut
  return Math.max(0, effectiveContext - outputReserve)
}

// kilocode_change start - distinguish true context exhaustion from economic threshold compaction
export function isHardOverflow(input: {
  cfg: ConfigV1.Info
  tokens: SessionV1.Assistant["tokens"]
  model: Provider.Model
  outputTokenMax?: number
}) {
  if (input.cfg.compaction?.auto === false) return false
  if (KiloSessionOverflow.effectiveContext(input) === 0) return false

  const count = KiloSessionOverflow.count(input.tokens)
  return count >= usable(input)
}
// kilocode_change end

export function isOverflow(input: {
  cfg: ConfigV1.Info
  tokens: SessionV1.Assistant["tokens"]
  model: Provider.Model
  outputTokenMax?: number
}) {
  if (input.cfg.compaction?.auto === false) return false
  if (KiloSessionOverflow.effectiveContext(input) === 0) return false // kilocode_change

  const count = KiloSessionOverflow.count(input.tokens) // kilocode_change
  // kilocode_change start - enforce configured threshold_percent after steps as well as in preflight
  const cap = KiloSessionOverflow.limit({ cfg: input.cfg, model: input.model, usable: usable(input) })
  return count >= cap
  // kilocode_change end
}
