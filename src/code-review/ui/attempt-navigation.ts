import type { ReviewRequest } from "./model/anchor.ts"

export function reviewRequestForAttempt(input: {
  attemptID?: string
  status?: string
  artifact?: string | null
}): ReviewRequest {
  const attemptID = input.attemptID
  const hasAttemptID = typeof attemptID === "string" && attemptID.length > 0
  const hasArtifact = typeof input.artifact === "string" && input.artifact.length > 0
  const live =
    hasAttemptID && !hasArtifact && (input.status === "running" || input.status === "verifying")
  return {
    mode: live ? "live" : "attempt",
    ...(hasAttemptID ? { attemptID } : {}),
  }
}
