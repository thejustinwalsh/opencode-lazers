import type { CodeReviewReviewedBaseline } from "../../contract.ts"
import type { ReviewRequest } from "./anchor.ts"
import type { Revision } from "./request.ts"

export type AttemptChoice = { value: string; label: string }
export type SinceChoice = { value: string; label: string }

export function sinceBaseValue(request: ReviewRequest) {
  if (request.baseComparisonID) return `comparison:${request.baseComparisonID}`
  if (request.baseAttemptID) return `attempt:${request.baseAttemptID}`
  return ""
}

export function sinceBaseChoices(input: {
  request: ReviewRequest
  baselines: readonly CodeReviewReviewedBaseline[]
  attempts: readonly AttemptChoice[]
}): SinceChoice[] {
  const { request, baselines, attempts } = input
  const choices = [
    ...baselines
      .filter((baseline) => baseline.identity.attemptID !== request.headAttemptID)
      .map((baseline) => ({
        value: `comparison:${baseline.comparisonID}`,
        label: `Reviewed · ${new Date(baseline.reviewedAt * 1000).toLocaleDateString()}`,
      })),
    ...attempts
      .filter((attempt) => attempt.value !== request.headAttemptID)
      .map((attempt) => ({ value: `attempt:${attempt.value}`, label: attempt.label })),
  ]
  const selected = sinceBaseValue(request)
  return selected && !choices.some((choice) => choice.value === selected)
    ? [...choices, { value: selected, label: "Previously selected baseline" }]
    : choices
}

export function sinceHeadChoices(input: {
  request: ReviewRequest
  baselines: readonly CodeReviewReviewedBaseline[]
  revisions: readonly Revision[]
  attempts: readonly AttemptChoice[]
}): AttemptChoice[] {
  const { request, baselines, revisions, attempts } = input
  const baseID = selectedBaseAttempt(request, baselines)
  const base = revisions.find((revision) => revision.attemptID === baseID)
  const choices = attempts.filter((attempt) => {
    if (attempt.value === baseID) return false
    const head = revisions.find((revision) => revision.attemptID === attempt.value)
    return !base || !head || head.attemptNumber > base.attemptNumber
  })
  const selected = request.headAttemptID
  const selectedRevision = revisions.find((revision) => revision.attemptID === selected)
  const validSelected =
    selected &&
    selected !== baseID &&
    (!base || !selectedRevision || selectedRevision.attemptNumber > base.attemptNumber)
  return validSelected && !choices.some((choice) => choice.value === selected)
    ? [{ value: selected, label: "Previously selected attempt" }, ...choices]
    : choices
}

export function sinceBaseRequest(input: {
  value: string
  request: ReviewRequest
  baselines: readonly CodeReviewReviewedBaseline[]
  revisions: readonly Revision[]
}): ReviewRequest | undefined {
  const { value, request, baselines, revisions } = input
  const baseComparisonID = value.startsWith("comparison:")
    ? value.slice("comparison:".length)
    : undefined
  const baseAttemptID = baseComparisonID
    ? (baselines.find((baseline) => baseline.comparisonID === baseComparisonID)?.identity
        .attemptID ?? undefined)
    : value.startsWith("attempt:")
      ? value.slice("attempt:".length)
      : undefined
  if (!baseComparisonID && !baseAttemptID) return undefined
  const headAttemptID = request.headAttemptID
  const base = revisions.find((revision) => revision.attemptID === baseAttemptID)
  const head = revisions.find((revision) => revision.attemptID === headAttemptID)
  const keepHead =
    headAttemptID &&
    headAttemptID !== baseAttemptID &&
    (!base || !head || head.attemptNumber > base.attemptNumber)
  return {
    mode: "since",
    ...(baseComparisonID ? { baseComparisonID } : { baseAttemptID }),
    ...(keepHead ? { headAttemptID } : {}),
  }
}

function selectedBaseAttempt(
  request: ReviewRequest,
  baselines: readonly CodeReviewReviewedBaseline[],
) {
  if (!request.baseComparisonID) return request.baseAttemptID
  return baselines.find((baseline) => baseline.comparisonID === request.baseComparisonID)?.identity
    .attemptID
}
