import { $RAW } from "solid-js/store"

function rawValue(value: unknown): unknown {
  let current = value
  while (typeof current === "object" && current !== null) {
    const next = (current as Record<symbol, unknown>)[$RAW]
    if (next === undefined || next === current) break
    current = next
  }
  return current
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function track(seen: WeakMap<object, unknown>, original: unknown, target: object, copy: unknown): void {
  seen.set(target, copy)
  if (typeof original === "object" && original !== null && original !== target) {
    seen.set(original, copy)
  }
}

function cloneArray(original: unknown, target: unknown[], seen: WeakMap<object, unknown>): unknown[] {
  const copy: unknown[] = []
  track(seen, original, target, copy)
  for (let i = 0; i < target.length; i += 1) {
    copy[i] = cloneValue(target[i], seen)
  }
  return copy
}

function cloneMap(original: unknown, target: Map<unknown, unknown>, seen: WeakMap<object, unknown>) {
  const copy = new Map()
  track(seen, original, target, copy)
  for (const [k, v] of target.entries()) {
    copy.set(cloneValue(k, seen), cloneValue(v, seen))
  }
  return copy
}

function cloneSet(original: unknown, target: Set<unknown>, seen: WeakMap<object, unknown>) {
  const copy = new Set()
  track(seen, original, target, copy)
  for (const v of target.values()) {
    copy.add(cloneValue(v, seen))
  }
  return copy
}

function cloneRecord(original: unknown, target: Record<string, unknown>, seen: WeakMap<object, unknown>) {
  const copy: Record<string, unknown> = {}
  track(seen, original, target, copy)
  for (const key of Object.keys(target)) {
    copy[key] = cloneValue(target[key], seen)
  }
  return copy
}

function cloneValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  const target = rawValue(value)
  if (typeof target !== "object" || target === null) return target

  const existing = seen.get(target)
  if (existing !== undefined) return existing

  if (Array.isArray(target)) return cloneArray(value, target, seen)
  if (target instanceof Date) return new Date(target.getTime())
  if (target instanceof RegExp) return new RegExp(target.source, target.flags)
  if (target instanceof Map) return cloneMap(value, target, seen)
  if (target instanceof Set) return cloneSet(value, target, seen)
  if (isPlainObject(target)) return cloneRecord(value, target as Record<string, unknown>, seen)

  // Structured-cloneable host/binary objects (ArrayBuffer, TypedArray, Blob, File, etc.)
  return target
}

/**
 * Recursively strips SolidJS store `Proxy` wrappers into plain structured-cloneable
 * values without mutating the source store. Chromium/V8's `postMessage` and
 * `setState` run HTML structured clone and throw `DataCloneError` on any `Proxy`.
 */
export function plainClone<T>(value: T): T {
  return cloneValue(value, new WeakMap()) as T
}
