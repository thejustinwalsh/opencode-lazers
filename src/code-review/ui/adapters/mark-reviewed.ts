import type { CodeReviewComparison, CodeReviewReviewedBaseline } from "../../contract.ts"
import type { ReviewTransport } from "../transport.ts"

export async function markReviewedForTask(input: {
  transport: ReviewTransport
  comparison: CodeReviewComparison
  taskID: string
  signal: AbortSignal
  currentTransport: () => ReviewTransport | undefined
  currentTaskID: () => string | null | undefined
  addBaseline: (baseline: CodeReviewReviewedBaseline, taskID: string) => void
  onSuccess: () => void
  onError: (error: unknown) => void
}) {
  const ownsResult = () =>
    input.currentTaskID() === input.taskID &&
    input.currentTransport() === input.transport &&
    !input.signal.aborted
  try {
    const baseline = await input.transport.markReviewed(
      input.comparison,
      crypto.randomUUID(),
      input.signal,
    )
    if (!ownsResult()) return
    input.addBaseline(baseline, input.taskID)
    input.onSuccess()
  } catch (error) {
    if (ownsResult()) input.onError(error)
  }
}
