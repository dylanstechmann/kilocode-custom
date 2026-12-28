import {
  formatKiloEmbeddingModelLabel,
  getKiloEmbeddingModel,
  type KiloEmbeddingModelCatalog,
} from "@kilocode/kilo-indexing/embedding-models"
import type { IndexingProvider } from "../../types/messages"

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
