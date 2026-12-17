const TRANSIENT_FS_ERROR_CODES = new Set(["EIO", "EBUSY", "EAGAIN", "EMFILE", "ENFILE", "ETIMEDOUT", "ESTALE"])
const TRANSIENT_FS_MESSAGE_PATTERN = /\b(?:EIO|EBUSY|EAGAIN|EMFILE|ENFILE|ETIMEDOUT|ESTALE):/

export const DEFAULT_FS_RETRY_ATTEMPTS = 4
export const DEFAULT_FS_RETRY_DELAY_MS = 150

/**
 * Returns true when an error represents a transient filesystem or mount I/O error
 * (such as WSL2/Docker 9p `EIO` bursts or temporary host file locks). Also inspects
 * serialized error messages because worker RPC strips `.code` across `postMessage`.
 */
export function isTransientFsError(err: unknown, depth = 0): boolean {
  if (!err || depth > 3) return false
  if (typeof err === "string") return TRANSIENT_FS_MESSAGE_PATTERN.test(err)
  if (typeof err !== "object") return false

  const candidate = err as { code?: unknown; message?: unknown; cause?: unknown }
  if (typeof candidate.code === "string" && TRANSIENT_FS_ERROR_CODES.has(candidate.code)) {
    return true
  }
  if (typeof candidate.message === "string" && TRANSIENT_FS_MESSAGE_PATTERN.test(candidate.message)) {
    return true
  }
  if (candidate.cause !== undefined && candidate.cause !== err) {
    return isTransientFsError(candidate.cause, depth + 1)
  }
  return false
}

export async function withFsRetry<T>(
  operation: () => Promise<T>,
  options?: { maxAttempts?: number; baseDelayMs?: number },
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_FS_RETRY_ATTEMPTS)
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_FS_RETRY_DELAY_MS)

  let attempt = 0
  while (true) {
    attempt += 1
    try {
      return await operation()
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientFsError(err)) {
        throw err
      }
      const delay = baseDelayMs * 2 ** (attempt - 1)
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }
}
