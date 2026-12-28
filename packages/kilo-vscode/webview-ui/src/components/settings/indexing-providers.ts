import {
  formatKiloEmbeddingModelLabel,
  getKiloEmbeddingModel,
  type KiloEmbeddingModelCatalog,
} from "@kilocode/kilo-indexing/embedding-models"
import { COMPOSER } from "../../context/session-model-store"
import { compactIndexingOverride } from "../../context/tab-config-utils"
import type { IndexingProvider, SessionIndexingOverride } from "../../types/messages"

export const INDEXING_PROVIDERS: Array<{ value: IndexingProvider; label: string }> = [
  { value: "kilo", label: "Kilo" },
  { value: "openai", label: "OpenAI" },
  { value: "ollama", label: "Ollama (local)" },
  { value: "openai-compatible", label: "OpenAI-Compatible" },
  { value: "gemini", label: "Gemini" },
  { value: "mistral", label: "Mistral" },
  { value: "vercel-ai-gateway", label: "Vercel AI Gateway" },
  { value: "bedrock", label: "AWS Bedrock" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "voyage", label: "Voyage" },
]

export function defaultKiloEmbeddingModel(catalog: KiloEmbeddingModelCatalog): string {
  return getKiloEmbeddingModel(catalog.defaultModel, catalog)?.id ?? catalog.defaultModel
}

export function kiloEmbeddingModelOptions(catalog: KiloEmbeddingModelCatalog): Array<{ value: string; label: string }> {
  return catalog.models.map((model) => ({
    value: model.id,
    label: formatKiloEmbeddingModelLabel(model),
  }))
}

export function resolveKnownKiloEmbeddingModel(
  catalog: KiloEmbeddingModelCatalog,
  model: string | null | undefined,
): string | undefined {
  return getKiloEmbeddingModel(model ?? undefined, catalog)?.id
}

export function isRemoteIndexingSessionID(id: string | undefined): id is string {
  return Boolean(id && id !== COMPOSER && !id.startsWith("cloud:") && !/^(?:sidebar-)?pending:/.test(id))
}

export function commitTabIndexingOverride(input: {
  id: string
  current: SessionIndexingOverride | null | undefined
  patch: Partial<SessionIndexingOverride>
  onBeforeDraftRescan: () => void
  setSessionIndexing: (next: SessionIndexingOverride | null, id: string) => void
  rescan: (sessionID: string | undefined, override: SessionIndexingOverride, draftKey: string) => void
  requestStatus: (sessionID: string | undefined, override: null, draftKey: string) => void
}): void {
  const next = compactIndexingOverride({ ...(input.current ?? {}), ...input.patch })
  const isRemote = isRemoteIndexingSessionID(input.id)
  if (!isRemote && next?.enabled === true) {
    input.onBeforeDraftRescan()
  }
  input.setSessionIndexing(next, input.id)
  if (!isRemote) {
    if (next?.enabled === true) input.rescan(undefined, next, input.id)
    else input.requestStatus(undefined, null, input.id)
  }
}
