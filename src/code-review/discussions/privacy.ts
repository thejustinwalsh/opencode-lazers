import { privacyStats, safeText, safeValue } from "../../trajectory/privacy.ts"

const PREFIX = "code-review:"

/**
 * Reuse the host credential patterns without its structured-JSON projection or display truncation.
 * The prefix makes even JSON-looking source prose a plain text scan; the length bound is larger
 * than the input, and redaction can only shorten it.
 */
export function redactReviewText(value: string): string {
  const marked = PREFIX + value
  return safeText(marked, privacyStats(), marked.length).slice(PREFIX.length)
}

/** Generic task context is display data, so use the fail-closed bounded trajectory projection. */
export function redactReviewValue(value: unknown): unknown {
  return safeValue(value, privacyStats())
}

/** Error text is observable through native tools and RPC diagnostics; never retain the raw cause. */
export function safeReviewError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(redactReviewText(message))
}
