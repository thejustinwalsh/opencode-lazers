import { createLatest } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { CodeReviewReviewedBaseline, CodeReviewMode } from "../../contract.ts"
import type {
  CodeReviewIntegratedComparison,
  CodeReviewIntegration,
} from "../../integrations/contract.ts"
import type { ReviewRequest } from "../model/anchor.ts"
import type { Revision } from "../model/request.ts"
import { sinceHeadChoices, sinceHeadRequest, sinceHeadValue } from "../model/since-options.ts"
import type { AttemptChoice } from "../model/since-options.ts"
import type { ReviewTransport } from "../transport.ts"
import { sinceLandedHeadChoices } from "./since-heads.ts"

type LandedInput = {
  taskID: string
  baseComparisonID: string
  baselines: readonly CodeReviewReviewedBaseline[]
  integrations: readonly CodeReviewIntegration[]
  transport: NonNullable<ReviewTransport["integrations"]>
  review: ReviewTransport
  key: string
}

type SelectedLandedHead = {
  current: LandedInput
  integration: CodeReviewIntegration
  baseline: CodeReviewReviewedBaseline
}

/** Owns current landed-head choices and guards native resolution before changing a Since pair. */
export function createSinceHeadSelection(input: {
  taskID: () => string | null | undefined
  contextKey: () => string | undefined
  mode: () => CodeReviewMode
  request: () => ReviewRequest
  baselines: () => readonly CodeReviewReviewedBaseline[]
  revisions: () => readonly Revision[]
  attempts: () => readonly AttemptChoice[]
  integrations: () => readonly CodeReviewIntegration[]
  /** Show the landed work that follows this one; the reviewed baseline may be in no loaded window. */
  locate(integration: CodeReviewIntegration): void
  transport: () => ReviewTransport | undefined
  refresh: () => number
  apply(request: ReviewRequest): void
}) {
  const landedInput = createMemo<LandedInput | undefined>(() => {
    const review = input.transport()
    const transport = review?.integrations
    const taskID = input.taskID()
    const baseComparisonID = input.request().baseComparisonID
    if (!review || !transport || !taskID || input.mode() !== "since" || !baseComparisonID)
      return undefined
    const baselines = input.baselines()
    const integrations = input.integrations()
    const key = JSON.stringify([
      taskID,
      baseComparisonID,
      input.contextKey(),
      input.refresh(),
      baselines.map((baseline) => baseline.comparisonID),
      integrations.map((entry) => ({
        id: entry.id,
        taskID: entry.taskID,
        planID: entry.planID,
        attemptID: entry.attemptID,
        createdAt: entry.createdAt,
        lineage: entry.lineage,
        target: entry.target,
        targetBeforeRevision: entry.targetBeforeRevision,
        targetAfterRevision: entry.targetAfterRevision,
      })),
    ])
    return { taskID, baseComparisonID, baselines, integrations, transport, review, key }
  })
  const latest = createLatest(
    landedInput,
    async ({ taskID, baseComparisonID, baselines, integrations, transport, key }, signal) => {
      const base = await transport.baseline(taskID, baseComparisonID, signal)
      return {
        key,
        base,
        choices: await sinceLandedHeadChoices({
          taskID,
          baseComparisonID,
          baselines,
          integrations: base
            ? [base, ...integrations.filter((entry) => entry.id !== base.id)]
            : integrations,
          transport,
          signal,
        }),
      }
    },
  )
  createEffect(() => {
    const result = latest.latest
    if (result?.base && result.key === landedInput()?.key) input.locate(result.base)
  })
  const currentChoices = () => {
    const current = landedInput()
    const result = latest.latest
    return current && result?.key === current.key ? result.choices : []
  }
  const [selectionError, setSelectionError] = createSignal("")
  let controller: AbortController | undefined
  let ownerKey: string | undefined
  let sequence = 0
  createEffect(() => {
    const key = landedInput()?.key
    if (key === ownerKey) return
    ownerKey = key
    controller?.abort()
    controller = undefined
    sequence += 1
    setSelectionError("")
  })
  onCleanup(() => controller?.abort())

  const options = () =>
    sinceHeadChoices({
      request: input.request(),
      baselines: input.baselines(),
      revisions: input.revisions(),
      attempts: input.attempts(),
      landedChoices: currentChoices(),
    })
  const notice = () => {
    if (selectionError()) return selectionError()
    const error = latest.error
    return error
      ? `Landed comparison choices unavailable: ${error instanceof Error ? error.message : String(error)}`
      : undefined
  }
  const choose = async (value: string) => {
    setSelectionError("")
    const request = input.request()
    if (!value.startsWith("integration:")) {
      controller?.abort()
      controller = undefined
      input.apply(sinceHeadRequest(value, request))
      return
    }
    await chooseLandedHead(value, request)
  }

  async function chooseLandedHead(value: string, request: ReviewRequest) {
    const selection = selectedLandedHead(value, landedInput(), currentChoices())
    if (!selection) {
      setSelectionError("That landed comparison is no longer available. Refresh and choose again.")
      return
    }

    controller?.abort()
    const active = new AbortController()
    controller = active
    const activeSequence = ++sequence
    await resolveLandedHead({
      selection,
      request,
      signal: active.signal,
      isLatest: () => activeSequence === sequence,
      isCurrent: () => landedInput()?.key === selection.current.key,
      apply: input.apply,
      setError: setSelectionError,
      clear: () => {
        if (activeSequence === sequence) controller = undefined
      },
    })
  }

  return {
    options,
    notice,
    choose,
    selectedValue: () => sinceHeadValue(input.request()),
  }
}

function selectedLandedHead(
  value: string,
  current: LandedInput | undefined,
  choices: readonly { value: string }[],
): SelectedLandedHead | undefined {
  if (!current || !choices.some((choice) => choice.value === value)) return undefined
  const integrationID = value.slice("integration:".length)
  const integration = current.integrations.find((entry) => entry.id === integrationID)
  const baseline = current.baselines.find(
    (entry) => entry.comparisonID === current.baseComparisonID,
  )
  return integration && baseline ? { current, integration, baseline } : undefined
}

type LandedHeadResolution = {
  selection: SelectedLandedHead
  request: ReviewRequest
  signal: AbortSignal
  isLatest(): boolean
  isCurrent(): boolean
  apply(request: ReviewRequest): void
  setError(error: string): void
  clear(): void
}

async function resolveLandedHead(input: LandedHeadResolution) {
  try {
    await applyLandedHead(input)
  } catch (error) {
    if (!input.signal.aborted && input.isLatest())
      input.setError(error instanceof Error ? error.message : String(error))
  } finally {
    input.clear()
  }
}

async function applyLandedHead(input: LandedHeadResolution) {
  const { current, integration } = input.selection
  const result = await current.transport.resolve(current.taskID, integration.id, input.signal)
  if (input.signal.aborted || !input.isLatest()) return
  if (!isCurrentLandedHead(result, input.selection, input.isCurrent))
    throw new Error("The landed comparison changed or is unavailable. Refresh and choose again.")
  await validateLandedPair(current, result.comparison.identity.comparisonID, input.signal)
  if (input.signal.aborted || !input.isLatest() || !input.isCurrent()) return
  input.apply(
    sinceHeadRequest(`comparison:${result.comparison.identity.comparisonID}`, input.request),
  )
}

async function validateLandedPair(
  current: LandedInput,
  headComparisonID: string,
  signal: AbortSignal,
) {
  const pair = await current.review.resolve(
    {
      taskID: current.taskID,
      mode: "since",
      baseComparisonID: current.baseComparisonID,
      headComparisonID,
    },
    signal,
  )
  if (!pair.available)
    throw new Error(pair.unavailableReason ?? "The selected landed progression is unavailable.")
}

function isCurrentLandedHead(
  result: CodeReviewIntegratedComparison,
  selection: SelectedLandedHead,
  isCurrent: () => boolean,
) {
  const { integration, comparison } = result
  const { current, integration: selectedIntegration, baseline } = selection
  return Boolean(
    isCurrent() &&
    comparison.available &&
    comparisonBelongsToIntegration(
      comparison,
      integration,
      current.taskID,
      baseline.identity.projectID,
    ) &&
    integrationMatchesSelection(
      integration,
      selectedIntegration,
      baseline.identity.projectID,
      current.taskID,
    ),
  )
}

function comparisonBelongsToIntegration(
  comparison: CodeReviewIntegratedComparison["comparison"],
  integration: CodeReviewIntegration,
  taskID: string,
  projectID: string,
) {
  const identity = comparison.identity
  return (
    identity.taskID === taskID &&
    identity.projectID === projectID &&
    identity.mode === "since" &&
    identity.baseRevision === integration.targetBeforeRevision &&
    identity.headRevision === integration.targetAfterRevision &&
    identity.planID === integration.planID &&
    identity.attemptID === integration.attemptID
  )
}

function integrationMatchesSelection(
  integration: CodeReviewIntegration,
  selected: CodeReviewIntegration,
  projectID: string,
  taskID: string,
) {
  return (
    integrationIsSelected(integration, selected) &&
    integrationHasProvenTarget(integration, selected.target?.id, projectID, taskID)
  )
}

function integrationIsSelected(
  integration: CodeReviewIntegration,
  selected: CodeReviewIntegration,
) {
  return (
    integration.id === selected.id &&
    integration.planID === selected.planID &&
    integration.attemptID === selected.attemptID &&
    integration.targetBeforeRevision === selected.targetBeforeRevision &&
    integration.targetAfterRevision === selected.targetAfterRevision
  )
}

function integrationHasProvenTarget(
  integration: CodeReviewIntegration,
  selectedTargetID: string | undefined,
  projectID: string,
  taskID: string,
) {
  const target = integration.target
  return (
    integration.taskID === taskID &&
    integration.lineage === "proven" &&
    target?.projectID === projectID &&
    target.id === selectedTargetID &&
    Boolean(target.taskIDs.includes(taskID))
  )
}
