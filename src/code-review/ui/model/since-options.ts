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
  revisions: readonly Revision[]
  attempts: readonly AttemptChoice[]
  implicitHeadAttemptID?: string | null
}): SinceChoice[] {
  const { request, baselines, revisions, attempts } = input
  const headAttemptID = request.headAttemptID ?? input.implicitHeadAttemptID ?? undefined
  if (!headAttemptID) return []
  const choices = [
    ...baselines
      .filter((baseline) =>
        validBaselineAttempt(baseline.identity.attemptID, headAttemptID, revisions),
      )
      .map((baseline) => ({
        value: `comparison:${baseline.comparisonID}`,
        label: `Reviewed · ${new Date(baseline.reviewedAt * 1000).toLocaleDateString()}`,
      })),
    ...attempts
      .filter((attempt) => validBaselineAttempt(attempt.value, headAttemptID, revisions))
      .map((attempt) => ({ value: `attempt:${attempt.value}`, label: attempt.label })),
  ]
  const selected = sinceBaseValue(request)
  const selectedAttemptID = selectedBaseAttempt(request, baselines)
  return selected &&
    validBaselineAttempt(selectedAttemptID, headAttemptID, revisions) &&
    !choices.some((choice) => choice.value === selected)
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
  implicitHeadAttemptID?: string | null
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
  const headAttemptID = request.headAttemptID ?? input.implicitHeadAttemptID ?? undefined
  if (!headAttemptID) return undefined
  const selectedBaseAttemptID =
    baseAttemptID ??
    baselines.find((baseline) => baseline.comparisonID === baseComparisonID)?.identity.attemptID
  if (!validBaselineAttempt(selectedBaseAttemptID, headAttemptID, revisions)) return undefined
  const base = revisions.find((revision) => revision.attemptID === baseAttemptID)
  const head = revisions.find((revision) => revision.attemptID === request.headAttemptID)
  const keepHead =
    request.headAttemptID &&
    request.headAttemptID !== baseAttemptID &&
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

function validBaselineAttempt(
  baseAttemptID: string | null | undefined,
  headAttemptID: string | undefined,
  revisions: readonly Revision[],
) {
  if (!baseAttemptID || !headAttemptID) return true
  if (baseAttemptID === headAttemptID) return false
  const base = revisions.find((revision) => revision.attemptID === baseAttemptID)
  const head = revisions.find((revision) => revision.attemptID === headAttemptID)
  return !base || !head || base.attemptNumber < head.attemptNumber
}
