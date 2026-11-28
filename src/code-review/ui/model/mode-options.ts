import type { CodeReviewMode } from "../../contract.ts"

const LABELS: Record<CodeReviewMode, string> = {
  task: "Task",
  attempt: "Attempt",
  since: "Since review",
  live: "Live",
  plan: "Plan",
}

export function reviewModeOptions(input: {
  artifactCount: number
  attemptCount: number
  reviewedCount: number
  hasMoreHistory: boolean
  hasMoreReviewed: boolean
  hasLatestRetained: boolean
  hasPlan: boolean
}) {
  const available: Record<CodeReviewMode, boolean> = {
    task: true,
    attempt: input.artifactCount > 0 || input.hasLatestRetained,
    since: [
      input.attemptCount > 1,
      input.reviewedCount > 0,
      input.hasMoreHistory,
      input.hasMoreReviewed,
    ].some(Boolean),
    live: true,
    plan: input.hasPlan,
  }
  return (Object.keys(LABELS) as CodeReviewMode[])
    .filter((mode) => available[mode])
    .map((mode) => ({ value: mode, label: LABELS[mode] }))
}
