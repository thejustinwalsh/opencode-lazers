import { checkResourcesSettled } from "../artifacts.ts"
import type { RunnerCheckReceipt } from "../artifacts.ts"
import { checkSettlementProblem, effectSuperseded, isRecord } from "../runtime-helpers.ts"
import type { AdoptionCheckRow, AdoptionRow, PlanRow, RunnerStore } from "../store.ts"
import type { AdoptionExecution } from "../adoption-execution.ts"
import type { CheckActivities } from "../check-activities.ts"
import type { TaskProposal } from "../../task.ts"
import { verificationActivitiesForDatabase } from "../verification-activities.ts"

type AdoptionCheck = TaskProposal["verification"][number]
type Phase = "task" | "combined"

type SettlementRuntime = Pick<
  AdoptionExecution,
  "adoptionCheckInputMatches" | "adoptionCheckReceiptMatches"
> &
  Pick<CheckActivities, "checkActivity" | "checkEffectActivity"> & {
    store: RunnerStore
  }

type AdoptionWorkspaceChecks = {
  phase: Phase
  artifact: string
  checks: readonly AdoptionCheck[]
}

function checkReceipt(value: unknown): RunnerCheckReceipt | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.command !== "string" ||
    typeof value.cwd !== "string" ||
    typeof value.artifact !== "string" ||
    typeof value.inputIdentity !== "string" ||
    typeof value.environmentIdentity !== "string" ||
    typeof value.timedOut !== "boolean" ||
    (typeof value.exitCode !== "number" && value.exitCode !== null)
  )
    return undefined
  return value as unknown as RunnerCheckReceipt
}

function parseJson(value: string | null): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function operationIdentity(
  adoption: AdoptionRow,
  phase: Phase,
  row: AdoptionCheckRow,
) {
  return {
    adoptionID: adoption.id,
    phase,
    checkID: row.check_id,
    inputFingerprint: row.input_fingerprint,
    workspace: row.workspace,
    artifact: row.artifact,
    receiptPath: row.receipt_path,
  }
}

function assertCheckRowsSettled(input: {
  runtime: SettlementRuntime
  adoption: AdoptionRow
  workspace: string
  strict: boolean
  phase: AdoptionWorkspaceChecks
}) {
  const { runtime, adoption, workspace, phase } = input
  const rows = runtime.store.adoptionChecks(adoption.id, phase.phase)
  const checks = new Map(phase.checks.map((check) => [check.id, check]))
  if (checks.size !== phase.checks.length)
    throw new Error("Adoption check procedure has duplicate identities; preserve the workspace")
  if (rows.some((row) => !checks.has(row.check_id)))
    throw new Error("Adoption worktree has an unowned check operation; preserve it")
  if (input.strict && rows.length !== phase.checks.length)
    throw new Error("Adoption worktree has no complete receipt for every check; preserve it")
  if (!input.strict) {
    // A missing check row can still have a live in-memory process. New activities bind it to the
    // exact workspace; legacy metadata without that binding remains a conservative blocker.
    for (const activity of verificationActivitiesForDatabase(runtime.store.repository.path)) {
      const metadata = activity.metadata
      if (
        metadata.kind === "adoption" &&
        metadata.planID === adoption.plan_id &&
        metadata.adoptionID === adoption.id &&
        metadata.phase === phase.phase &&
        (typeof metadata.workspace !== "string" || metadata.workspace === workspace) &&
        (activity.state !== "completed" || checkSettlementProblem(activity) !== undefined)
      )
        throw new Error("Adoption worktree has live or unsettled check activity; preserve it")
    }
  }

  for (const check of phase.checks) {
    const row = rows.find((item) => item.check_id === check.id)
    if (!row) continue
    if (
      row.adoption_id !== adoption.id ||
      row.phase !== phase.phase ||
      !runtime.adoptionCheckInputMatches(
        adoption,
        phase.phase,
        check,
        row,
        workspace,
        phase.artifact,
      )
      )
      throw new Error("Adoption check identity changed; preserve the workspace")

    const parsedReceipt = parseJson(row.receipt)
    const receipt =
      input.strict && isRecord(parsedReceipt)
        ? (parsedReceipt as unknown as RunnerCheckReceipt)
        : checkReceipt(parsedReceipt)
    const receiptMatches = Boolean(
      receipt && runtime.adoptionCheckReceiptMatches(receipt, row, check),
    )
    if (input.strict) {
      if (row.state === "completed" && receiptMatches) continue
      throw new Error("Adoption worktree check activity is not conclusively complete; preserve it")
    }
    const activity = runtime.checkActivity(
      `adoption:${adoption.id}:${phase.phase}:${row.check_id}`,
      operationIdentity(adoption, phase.phase, row),
    )
    const activitySettled =
      activity?.state === "completed" && checkSettlementProblem(activity) === undefined
    if (activity && !activitySettled)
      throw new Error("Adoption worktree has live check activity; preserve it")
    if (row.state === "completed" && receiptMatches && checkResourcesSettled(receipt!)) continue
    if (row.state === "uncertain")
      throw new Error("Adoption worktree check activity is uncertain; preserve it")
    if (row.state !== "intended" && row.state !== "completed")
      throw new Error("Adoption worktree check state is unknown; preserve it")
    if (activitySettled) continue
    throw new Error("Adoption worktree check activity has no conclusive settlement; preserve it")
  }
}

function setupReceiptSettled(payload: Record<string, unknown>, receiptValue: unknown) {
  if (!isRecord(receiptValue)) return false
  const receipt = checkReceipt(receiptValue.check)
  const check = isRecord(payload.check) ? payload.check : undefined
  return Boolean(
    receipt &&
      check &&
      typeof payload.workspace === "string" &&
      typeof payload.artifact === "string" &&
      typeof payload.identity === "string" &&
      typeof payload.environmentIdentity === "string" &&
      receipt.id === check.id &&
      receipt.command === check.command &&
      receipt.cwd === payload.workspace &&
      receipt.artifact === payload.artifact &&
      receipt.inputIdentity === payload.identity &&
      receipt.environmentIdentity === payload.environmentIdentity &&
      checkResourcesSettled(receipt),
  )
}

function assertSetupEffectsSettled(input: {
  runtime: SettlementRuntime
  plan: PlanRow
  adoption: AdoptionRow
  workspace: string
  workspaceArtifacts: ReadonlyMap<string, ReadonlySet<string>>
  strict: boolean
}) {
  if (input.strict) {
    for (const effect of input.runtime.store.effects(input.plan.id)) {
      if (effect.kind !== "adoption-profile-setup") continue
      const payload = JSON.parse(effect.payload) as { workspace?: unknown }
      if (
        (["intended", "uncertain", "held"].includes(effect.state) || effectSuperseded(effect)) &&
        payload.workspace === input.workspace
      )
        throw new Error(
          "Adoption profile setup has not conclusively settled; preserve the worktree",
        )
    }
    return
  }

  for (const effect of input.runtime.store.effects(input.plan.id)) {
    if (effect.kind !== "adoption-profile-setup") continue
    const payload = parseJson(effect.payload)
    if (!isRecord(payload))
      throw new Error("Adoption profile setup ownership is unavailable; preserve the workspace")
    if (payload.workspace === input.workspace && payload.adoptionID !== input.adoption.id)
      throw new Error("Adoption profile setup belongs to another adoption; preserve the workspace")
    if (payload.adoptionID !== input.adoption.id) continue
    if (
      typeof payload.workspace !== "string" ||
      typeof payload.artifact !== "string" ||
      !input.workspaceArtifacts.get(payload.workspace)?.has(payload.artifact)
    )
      throw new Error("Adoption profile setup artifact is not owned by this workspace")
    if (payload.workspace !== input.workspace) continue

    const activity = input.runtime.checkEffectActivity(effect)
    const activitySettled =
      activity?.state === "completed" && checkSettlementProblem(activity) === undefined
    if (activity && !activitySettled)
      throw new Error("Adoption profile setup has live activity; preserve the worktree")

    const receipt = parseJson(effect.receipt)
    if (effect.state === "completed") {
      if (setupReceiptSettled(payload, receipt)) continue
      if (activitySettled) continue
      throw new Error("Adoption profile setup receipt is not conclusively settled; preserve it")
    }
    if (effect.state === "failed" && isRecord(receipt)) {
      if (
        receipt.installed === false &&
        typeof receipt.error === "string" &&
        isRecord(receipt.setup) &&
        receipt.setup.adoptionID === input.adoption.id &&
        receipt.setup.workspace === input.workspace &&
        receipt.setup.artifact === payload.artifact &&
        receipt.setup.identity === payload.identity
      )
        continue
      if (receipt.superseded === true) {
        const previous = checkReceipt(isRecord(receipt.previous) ? receipt.previous.check : undefined)
        if (previous && setupReceiptSettled(payload, { check: previous })) continue
      }
      throw new Error("Adoption profile setup failure has no conclusive settlement; preserve it")
    }
    if (activitySettled) continue
    throw new Error("Adoption profile setup has not conclusively settled; preserve the worktree")
  }
}

/** Check only the operations that could have touched this exact adoption workspace. */
export function assertAdoptionOperationsSettled(input: {
  runtime: SettlementRuntime
  plan: PlanRow
  adoption: AdoptionRow
  workspace: string
  phases: readonly AdoptionWorkspaceChecks[]
  allowUnstartedChecks: boolean
}) {
  const workspaceArtifacts = new Map<string, Set<string>>()
  for (const [workspace, artifact] of [
    [input.adoption.task_workspace, input.adoption.descendant_commit],
    [input.adoption.combined_workspace, input.adoption.combined_artifact],
  ] as const) {
    if (!workspace || !artifact) continue
    const artifacts = workspaceArtifacts.get(workspace) ?? new Set<string>()
    artifacts.add(artifact)
    workspaceArtifacts.set(workspace, artifacts)
  }
  assertSetupEffectsSettled({
    ...input,
    workspaceArtifacts,
    strict: !input.allowUnstartedChecks,
  })
  for (const phase of input.phases)
    assertCheckRowsSettled({
      ...input,
      strict: !input.allowUnstartedChecks,
      phase,
    })
}
