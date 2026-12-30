// kilocode_change start - released readers persist tool content in the pre-1.17.13 shapes
//
// Kilo has shipped durable rows whose `content` uses `{type:"media"}` or `{type:"file",source}`.
// Before v1.17.13 the codec lived on the event schema, but upstream moved session events onto the
// wire (`SessionEvent.Durable` backs `/api/session/{id}/history`), so a schema-level transform now
// forks the generated OpenAPI surface into duplicate variants. Keyed on event type and applied only
// where rows enter and leave SQL, so the wire contract stays upstream's.
import { Schema } from "effect"
import { StoredToolContent } from "@opencode-ai/llm"

const decodeContent = Schema.decodeUnknownSync(Schema.Array(StoredToolContent))
const encodeContent = Schema.encodeUnknownSync(Schema.Array(StoredToolContent))

/** Durable event types carrying tool `content`. Unversioned, matching `Definition["type"]`. */
const CONTENT_TYPES = new Set(["session.next.tool.progress", "session.next.tool.success"])
/** Cap persisted patch size in event rows, matching Snapshot.MAX_DIFF_SIZE (256 KiB). */
const MAX_EVENT_PATCH_BYTES = 256 * 1024

function isOversizedPatch(value: unknown): boolean {
  return typeof value === "string" && Buffer.byteLength(value) > MAX_EVENT_PATCH_BYTES
}

function keepPatch(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined
  if (Buffer.byteLength(value) > MAX_EVENT_PATCH_BYTES) return undefined
  return value
}

/**
 * Strip heavy ephemeral tool metadata (full file before/after snapshots and raw diff text) from
 * a tool part object while preserving bounded patches and all read-model fields.
 */
export function slimToolPart(item: Record<string, unknown>): {
  changed: boolean
  value: Record<string, unknown>
} {
  if (item.type !== "tool") return { changed: false, value: item }
  const state = item.state
  if (typeof state !== "object" || state === null) return { changed: false, value: item }
  const st = state as Record<string, unknown>
  if (st.status !== "completed" && st.status !== "running") return { changed: false, value: item }
  const meta = st.metadata
  if (typeof meta !== "object" || meta === null) return { changed: false, value: item }
  const m = meta as Record<string, unknown>

  let changed = false
  let next: Record<string, unknown> = m

  if (m.diff !== undefined) {
    const { diff: _diff, ...rest } = next
    next = rest
    changed = true
  }

  if (typeof m.filediff === "object" && m.filediff !== null) {
    const fd = m.filediff as Record<string, unknown>
    if ("before" in fd || "after" in fd || isOversizedPatch(fd.patch)) {
      const { before: _b, after: _a, patch, ...rest } = fd
      const kept = keepPatch(patch)
      next = { ...next, filediff: { ...rest, ...(kept ? { patch: kept } : {}) } }
      changed = true
    }
  }

  if (Array.isArray(m.files) && m.files.length > 0) {
    const needs = m.files.some((f) => {
      if (typeof f !== "object" || f === null) return false
      const row = f as Record<string, unknown>
      return "before" in row || "after" in row || "diff" in row || isOversizedPatch(row.patch)
    })
    if (needs) {
      next = {
        ...next,
        files: m.files.map((f) => {
          if (typeof f !== "object" || f === null) return f
          const { before: _b, after: _a, patch, diff, ...rest } = f as Record<string, unknown>
          const kept = keepPatch(patch) ?? keepPatch(diff)
          return { ...rest, ...(kept ? { patch: kept } : {}) }
        }),
      }
      changed = true
    }
  }

  if (Array.isArray(m.results) && m.results.length > 0) {
    const needs = m.results.some((r) => {
      if (typeof r !== "object" || r === null) return false
      const row = r as Record<string, unknown>
      if ("diff" in row) return true
      const fd = row.filediff
      if (typeof fd !== "object" || fd === null) return false
      const file = fd as Record<string, unknown>
      return "before" in file || "after" in file || isOversizedPatch(file.patch)
    })
    if (needs) {
      next = {
        ...next,
        results: m.results.map((r) => {
          if (typeof r !== "object" || r === null) return r
          const { diff: _d, ...rest } = r as Record<string, unknown>
          if (typeof rest.filediff !== "object" || rest.filediff === null) return rest
          const { before: _b, after: _a, patch, ...file } = rest.filediff as Record<string, unknown>
          const kept = keepPatch(patch)
          return { ...rest, filediff: { ...file, ...(kept ? { patch: kept } : {}) } }
        }),
      }
      changed = true
    }
  }

  if (!changed) return { changed: false, value: item }
  return { changed: true, value: { ...item, state: { ...st, metadata: next } } }
}

function slimPartEvent(data: unknown): unknown {
  if (typeof data !== "object" || data === null) return data
  const record = data as Record<string, unknown>
  const part = record.part
  if (typeof part !== "object" || part === null) return data
  const slim = slimToolPart(part as Record<string, unknown>)
  if (!slim.changed) return data
  return { ...record, part: slim.value }
}

const mapContent = (type: string, data: unknown, convert: (content: readonly unknown[]) => unknown) => {
  if (!CONTENT_TYPES.has(type)) return data
  if (typeof data !== "object" || data === null) return data
  const content = (data as { readonly content?: unknown }).content
  if (!Array.isArray(content)) return data
  return { ...(data as Record<string, unknown>), content: convert(content) }
}

/** Released or current persisted `data` -> the shape `definition.data` expects. */
export const decode = (type: string, data: unknown) => mapContent(type, data, (content) => decodeContent(content))

/** Encoded `definition.data` -> the persisted shape released readers still parse. */
export const encode = (type: string, data: unknown) => {
  const base = type === "message.part.updated" ? slimPartEvent(data) : data
  return mapContent(type, base, (content) => encodeContent(content))
}
// kilocode_change end
