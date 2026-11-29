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
  if (request.headComparisonID)
    return baselines
      .filter((baseline) => baseline.comparisonID !== request.headComparisonID)
      .map((baseline) => ({
        value: `comparison:${baseline.comparisonID}`,
        label: `Reviewed · ${new Date(baseline.reviewedAt * 1000).toLocaleDateString()}`,
      }))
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
  landedChoices?: readonly SinceChoice[]
}): AttemptChoice[] {
  const { request, baselines, revisions, attempts } = input
  const landedChoices = input.landedChoices ?? []
  const comparisonChoices = (request.baseComparisonID ? baselines : [])
    .filter((baseline) => baseline.comparisonID !== request.baseComparisonID)
    .map((baseline) => ({
      value: `comparison:${baseline.comparisonID}`,
      label: `Reviewed · ${new Date(baseline.reviewedAt * 1000).toLocaleDateString()}`,
    }))
  const selectedComparison =
    request.baseComparisonID &&
    request.headComparisonID &&
    !comparisonChoices.some((choice) => choice.value === `comparison:${request.headComparisonID}`)
      ? [
          {
            value: `comparison:${request.headComparisonID}`,
            label: "Previously selected comparison",
          },
        ]
      : []
  if (request.baseComparisonID && request.headComparisonID)
    return [...selectedComparison, ...comparisonChoices, ...landedChoices]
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
    ? [
        { value: selected, label: "Previously selected attempt" },
        ...selectedComparison,
        ...comparisonChoices,
        ...landedChoices,
        ...choices,
      ]
    : [...selectedComparison, ...comparisonChoices, ...landedChoices, ...choices]
}

export function sinceBaseRequest(input: {
  value: string
  request: ReviewRequest
  baselines: readonly CodeReviewReviewedBaseline[]
  revisions: readonly Revision[]
  implicitHeadAttemptID?: string | null
}): ReviewRequest | undefined {
  return input.request.headComparisonID
    ? comparisonPairBaseRequest(input.value, input.request)
    : attemptBasedBaseRequest(input)
}

function comparisonPairBaseRequest(
  value: string,
  request: ReviewRequest,
): ReviewRequest | undefined {
  const baseComparisonID = value.startsWith("comparison:")
    ? value.slice("comparison:".length)
    : undefined
  if (!baseComparisonID || baseComparisonID === request.headComparisonID) return undefined
  return {
    mode: "since",
    baseComparisonID,
    headComparisonID: request.headComparisonID,
  }
}

function attemptBasedBaseRequest(input: {
  value: string
  request: ReviewRequest
  baselines: readonly CodeReviewReviewedBaseline[]
  revisions: readonly Revision[]
  implicitHeadAttemptID?: string | null
}): ReviewRequest | undefined {
  const { value, request, baselines, revisions } = input
  const base = selectedBaseValue(value, baselines)
  const headAttemptID = request.headAttemptID ?? input.implicitHeadAttemptID ?? undefined
  if (!base || !headAttemptID) return undefined
  if (!validBaselineAttempt(base.attemptID, headAttemptID, revisions)) return undefined
  const comparisonID = "comparisonID" in base ? base.comparisonID : undefined
  return {
    mode: "since",
    ...(comparisonID ? { baseComparisonID: comparisonID } : { baseAttemptID: base.attemptID }),
    ...(shouldKeepExplicitHead(request, base.attemptID, revisions) ? { headAttemptID } : {}),
  }
}

function selectedBaseValue(
  value: string,
  baselines: readonly CodeReviewReviewedBaseline[],
): { comparisonID: string; attemptID?: string } | { attemptID: string } | undefined {
  if (value.startsWith("comparison:")) {
    const comparisonID = value.slice("comparison:".length)
    const attemptID = baselines.find((baseline) => baseline.comparisonID === comparisonID)?.identity
      .attemptID
    return { comparisonID, ...(attemptID ? { attemptID } : {}) }
  }
  return value.startsWith("attempt:") ? { attemptID: value.slice("attempt:".length) } : undefined
}

function shouldKeepExplicitHead(
  request: ReviewRequest,
  baseAttemptID: string | undefined,
  revisions: readonly Revision[],
) {
  const explicitHead = request.headAttemptID
  if (!explicitHead || explicitHead === baseAttemptID) return false
  const base = revisions.find((revision) => revision.attemptID === baseAttemptID)
  const head = revisions.find((revision) => revision.attemptID === explicitHead)
  return !base || !head || head.attemptNumber > base.attemptNumber
}

export function sinceHeadValue(request: ReviewRequest): string {
  return request.headComparisonID
    ? `comparison:${request.headComparisonID}`
    : (request.headAttemptID ?? "")
}

export function sinceHeadRequest(value: string, request: ReviewRequest): ReviewRequest {
  if (value.startsWith("comparison:")) {
    const headComparisonID = value.slice("comparison:".length)
    return {
      mode: "since",
      ...(request.baseComparisonID ? { baseComparisonID: request.baseComparisonID } : {}),
      headComparisonID,
    }
  }
  return {
    mode: "since",
    ...(request.baseComparisonID ? { baseComparisonID: request.baseComparisonID } : {}),
    ...(request.baseAttemptID ? { baseAttemptID: request.baseAttemptID } : {}),
    ...(value ? { headAttemptID: value } : {}),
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
