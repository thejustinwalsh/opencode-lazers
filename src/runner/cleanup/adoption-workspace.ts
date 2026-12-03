import { PlanInput } from "../schema.ts"
import type { TaskProposal } from "../../task.ts"
import { isRecord } from "../runtime-helpers.ts"
import type { AdoptionExecution } from "../adoption-execution.ts"
import type { CheckActivities } from "../check-activities.ts"
import type { TaskRuntime } from "../runtime.ts"
import type { AdoptionRow, EffectRow, PlanRow } from "../store.ts"
import { assertAdoptionOperationsSettled } from "./adoption-settlement.ts"
import { WORKTREE_CREATION_KINDS } from "./facts.ts"

type Runtime = Pick<
  AdoptionExecution,
  "adoptionCheckInputMatches" | "adoptionCheckReceiptMatches"
> &
  Pick<CheckActivities, "checkActivity" | "checkEffectActivity"> & {
    dataDirectory: TaskRuntime["dataDirectory"]
    host: TaskRuntime["host"]
    store: TaskRuntime["store"]
  }

type CheckPhase = "task" | "combined"

function adoptionIDFromCreationEffect(source: EffectRow): string | undefined {
  try {
    const payload = JSON.parse(source.payload) as { adoptionID?: unknown }
    return typeof payload.adoptionID === "string" ? payload.adoptionID : undefined
  } catch {
    return undefined
  }
}

export function heldAdoptionAfterLanding(input: {
  mode: "integration" | "cancellation"
  planID: string
  source: EffectRow
  store: TaskRuntime["store"]
}) {
  if (
    input.mode !== "integration" ||
    !input.source.kind.startsWith("adoption-") ||
    !WORKTREE_CREATION_KINDS.includes(input.source.kind)
  )
    return false
  const adoptionID = adoptionIDFromCreationEffect(input.source)
  if (!adoptionID) return false
  const adoption = input.store.adoption(adoptionID)
  const plan = input.store.plan(input.planID)
  return (
    adoption?.plan_id === input.planID &&
    adoption.state === "held" &&
    ["cleaning", "cleanup-blocked", "integrated"].includes(plan?.state ?? "")
  )
}

function creationPayload(effect: EffectRow) {
  return JSON.parse(effect.payload) as {
    adoptionID?: unknown
    base?: unknown
  }
}

function parseCreationReceipt(effect: EffectRow): unknown {
  try {
    return JSON.parse(effect.receipt ?? "null") as unknown
  } catch {
    throw new Error("Adoption worktree has no completed creation receipt; preserve it")
  }
}

function hasCreationReceiptFields(
  value: Record<string, unknown>,
): value is Record<"workspace" | "base", string> {
  return typeof value.workspace === "string" && typeof value.base === "string"
}

function validatedCreationReceipt(value: unknown) {
  if (!isRecord(value) || !hasCreationReceiptFields(value))
    throw new Error("Adoption worktree has no completed creation receipt; preserve it")
  return { workspace: value.workspace, base: value.base }
}

function creationReceipt(effect: EffectRow) {
  return validatedCreationReceipt(parseCreationReceipt(effect))
}

function isHeldAfterLanding(
  runtime: Runtime,
  plan: PlanRow,
  adoption: AdoptionRow,
  allowCancelled: boolean,
) {
  const currentPlan = runtime.store.plan(plan.id)
  return (
    adoption.state === "held" &&
    !allowCancelled &&
    ["cleaning", "cleanup-blocked", "integrated"].includes(currentPlan?.state ?? "")
  )
}

function requireAdoption(adoption: AdoptionRow | undefined): asserts adoption is AdoptionRow {
  if (!adoption)
    throw new Error("Adoption worktree is not owned by an eligible adoption; preserve it")
}

function adoptionStateEligible(
  state: AdoptionRow["state"],
  allowCancelled: boolean,
  heldAfterLanding: boolean,
) {
  return state === "accepted" || (allowCancelled && state === "cancelled") || heldAfterLanding
}

function assertAdoptionPlanOwner(adoption: AdoptionRow, plan: PlanRow) {
  if (adoption.plan_id !== plan.id)
    throw new Error("Adoption worktree is not owned by an eligible adoption; preserve it")
}

function assertAdoptionStateEligible(
  adoption: AdoptionRow,
  allowCancelled: boolean,
  heldAfterLanding: boolean,
) {
  if (!adoptionStateEligible(adoption.state, allowCancelled, heldAfterLanding))
    throw new Error("Adoption worktree is not owned by an eligible adoption; preserve it")
}

function assertAdoptionWorkspaceMatches(
  adoption: AdoptionRow,
  workspace: string,
  phase: CheckPhase,
  artifact: unknown,
  receipt: ReturnType<typeof creationReceipt>,
) {
  const expectedWorkspace = phase === "task" ? adoption.task_workspace : adoption.combined_workspace
  const expectedArtifact =
    phase === "task" ? adoption.descendant_commit : adoption.combined_artifact
  if (expectedWorkspace !== workspace || expectedArtifact !== artifact || receipt.base !== artifact)
    throw new Error("Adoption worktree is not owned by an eligible adoption; preserve it")
}

function assertCreationRowIdentity(
  effect: EffectRow,
  plan: PlanRow,
  adoption: AdoptionRow,
  phase: CheckPhase,
) {
  const expectedTaskID = phase === "task" ? adoption.task_id : null
  if (
    effect.state !== "completed" ||
    effect.plan_id !== plan.id ||
    effect.task_id !== expectedTaskID ||
    effect.attempt_id !== null ||
    effect.kind !== `adoption-${phase}-worktree`
  )
    throw new Error("Adoption worktree creation receipt does not own this workspace; preserve it")
}

function assertCreationReceiptOwner(
  receipt: ReturnType<typeof creationReceipt>,
  workspace: string,
  adoption: AdoptionRow,
  payload: ReturnType<typeof creationPayload>,
) {
  if (
    payload.adoptionID !== adoption.id ||
    typeof payload.base !== "string" ||
    receipt.workspace !== workspace ||
    receipt.base !== payload.base
  )
    throw new Error("Adoption worktree creation receipt does not own this workspace; preserve it")
}

function assertCreationEffectOwnership(
  effect: EffectRow,
  plan: PlanRow,
  adoption: AdoptionRow,
  workspace: string,
  phase: CheckPhase,
  payload: ReturnType<typeof creationPayload>,
) {
  const receipt = creationReceipt(effect)
  assertCreationRowIdentity(effect, plan, adoption, phase)
  assertCreationReceiptOwner(receipt, workspace, adoption, payload)
  return receipt
}

function assertAdoptionOwner(
  effect: EffectRow,
  adoption: AdoptionRow | undefined,
  plan: PlanRow,
  workspace: string,
  phase: CheckPhase,
  artifact: unknown,
  payload: ReturnType<typeof creationPayload>,
  allowCancelled: boolean,
  heldAfterLanding: boolean,
) {
  requireAdoption(adoption)
  assertAdoptionPlanOwner(adoption, plan)
  assertAdoptionStateEligible(adoption, allowCancelled, heldAfterLanding)
  const receipt = assertCreationEffectOwnership(effect, plan, adoption, workspace, phase, payload)
  assertAdoptionWorkspaceMatches(adoption, workspace, phase, artifact, receipt)
}

function checkPhases(runtime: Runtime, plan: PlanRow, adoption: AdoptionRow, phase: CheckPhase) {
  const phases: CheckPhase[] =
    adoption.task_workspace === adoption.combined_workspace ? ["task", "combined"] : [phase]
  const planChecks = (): TaskProposal["verification"] =>
    PlanInput.parse(JSON.parse(plan.body)).verification
  return phases.map((checkPhase) => {
    const checks =
      checkPhase === "task"
        ? runtime.store.repository.get(adoption.task_id)?.proposal.verification
        : planChecks()
    const artifact = checkPhase === "task" ? adoption.descendant_commit : adoption.combined_artifact
    if (!checks || !artifact)
      throw new Error("Adoption check procedure is missing; preserve the workspace")
    return { phase: checkPhase, artifact, checks }
  })
}

async function assertHeldNativeActivity(
  runtime: Runtime,
  workspace: string,
  liveActivityError: (message: string) => Error,
) {
  const observe = runtime.host.observeWorktreeActivity
  if (!observe) throw new Error("Native worktree activity observation is unavailable; preserve it")
  const observation = await observe.call(runtime.host, workspace)
  if (observation.state !== "settled")
    throw liveActivityError(
      `Held adoption worktree has unsettled native activity; preserve it: ${observation.reason ?? "activity is unproven"}`,
    )
}

export async function assertAdoptionWorkspaceQuiescent(input: {
  runtime: Runtime
  plan: PlanRow
  effect: EffectRow
  workspace: string
  allowCancelled: boolean
  liveActivityError: (message: string) => Error
}) {
  const payload = creationPayload(input.effect)
  if (typeof payload.adoptionID !== "string")
    throw new Error("Adoption worktree ownership is missing; preserve the workspace")
  const adoption = input.runtime.store.adoption(payload.adoptionID)
  const phase: CheckPhase = input.effect.kind === "adoption-task-worktree" ? "task" : "combined"
  const heldAfterLanding = adoption
    ? isHeldAfterLanding(input.runtime, input.plan, adoption, input.allowCancelled)
    : false
  assertAdoptionOwner(
    input.effect,
    adoption,
    input.plan,
    input.workspace,
    phase,
    payload.base,
    payload,
    input.allowCancelled,
    heldAfterLanding,
  )
  const phases = checkPhases(input.runtime, input.plan, adoption!, phase)
  assertAdoptionOperationsSettled({
    runtime: input.runtime,
    plan: input.plan,
    adoption: adoption!,
    workspace: input.workspace,
    allowUnstartedChecks: heldAfterLanding,
    phases,
  })
  if (heldAfterLanding)
    await assertHeldNativeActivity(input.runtime, input.workspace, input.liveActivityError)
}
