import type { CodeReviewSourceIdentity } from "../../contract.ts"
import type { CodeReviewRange } from "../../discussions/contract.ts"

/** Stable across a retry, but distinct for every exact pinned source range. */
export async function reviewThreadRequestID(
  source: CodeReviewSourceIdentity,
  range: CodeReviewRange,
): Promise<string> {
  const identity = JSON.stringify([
    source.version,
    source.projectID,
    source.taskID,
    source.planID,
    source.attemptID,
    source.comparisonID,
    source.mode,
    source.side,
    source.path,
    source.revision,
    range.startLine,
    range.endLine,
    range.startCol,
    range.endCol,
  ])
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(identity),
  )
  const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
  return `review-thread:${fingerprint}`
}
