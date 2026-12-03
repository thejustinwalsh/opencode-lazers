import { readFileSync } from "node:fs"
import { join } from "node:path"
import { checkResourcesSettled } from "../artifacts.ts"
import type { RunnerCheckReceipt } from "../artifacts.ts"
import { checkSettlementProblem, effectSuperseded, isRecord } from "../runtime-helpers.ts"
import type { AdoptionCheckRow, AdoptionRow, EffectRow, PlanRow, RunnerStore } from "../store.ts"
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
    dataDirectory: string
    store: RunnerStore
  }

type AdoptionWorkspaceChecks = {
  phase: Phase
  artifact: string
  checks: readonly AdoptionCheck[]
}

type CheckRowsInput = {
  runtime: SettlementRuntime
  plan: PlanRow
  adoption: AdoptionRow
  workspace: string
  strict: boolean
  phase: AdoptionWorkspaceChecks
}

const receiptTextFields = [
  "id",
  "command",
  "cwd",
  "artifact",
  "inputIdentity",
  "environmentIdentity",
] as const

function receiptTextFieldsAreValid(value: Record<string, unknown>) {
  return receiptTextFields.every((field) => typeof value[field] === "string")
}

function receiptExitCodeIsValid(value: unknown) {
  return typeof value === "number" || value === null
}

function receiptFieldsAreValid(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  return (
    receiptTextFieldsAreValid(value) &&
    typeof value.timedOut === "boolean" &&
    receiptExitCodeIsValid(value.exitCode)
  )
}

function checkReceipt(value: unknown): RunnerCheckReceipt | undefined {
  return receiptFieldsAreValid(value) ? (value as unknown as RunnerCheckReceipt) : undefined
}

function parseJson(value: string | null): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function operationIdentity(adoption: AdoptionRow, phase: Phase, row: AdoptionCheckRow) {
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

function assertCheckDefinitions(input: CheckRowsInput, rows: AdoptionCheckRow[]) {
  const checks = new Map(input.phase.checks.map((check) => [check.id, check]))
  if (checks.size !== input.phase.checks.length)
    throw new Error("Adoption check procedure has duplicate identities; preserve the workspace")
  if (rows.some((row) => !checks.has(row.check_id)))
    throw new Error("Adoption worktree has an unowned check operation; preserve it")
  if (input.strict && rows.length !== input.phase.checks.length)
    throw new Error("Adoption worktree has no complete receipt for every check; preserve it")
}

function assertCheckRowIdentity(
  runtime: SettlementRuntime,
  adoption: AdoptionRow,
  workspace: string,
  phase: AdoptionWorkspaceChecks,
  check: AdoptionCheck,
  row: AdoptionCheckRow,
) {
  if (
    row.adoption_id !== adoption.id ||
    row.phase !== phase.phase ||
    !runtime.adoptionCheckInputMatches(adoption, phase.phase, check, row, workspace, phase.artifact)
  )
    throw new Error("Adoption check identity changed; preserve the workspace")
}

function phaseActivityMayTouchWorkspace(
  metadata: Record<string, unknown>,
  plan: PlanRow,
  adoption: AdoptionRow,
  phase: Phase,
) {
  if (
    metadata.kind !== "adoption" ||
    metadata.adoptionID !== adoption.id ||
    (metadata.planID !== plan.id && metadata.planID !== undefined)
  )
    return false
  return metadata.phase === phase || (metadata.phase !== "task" && metadata.phase !== "combined")
}

function assertPhaseActivitiesSettled(input: CheckRowsInput) {
  for (const activity of verificationActivitiesForDatabase(input.runtime.store.repository.path)) {
    if (
      !phaseActivityMayTouchWorkspace(
        activity.metadata,
        input.plan,
        input.adoption,
        input.phase.phase,
      )
    )
      continue
    if (activity.state !== "completed" || checkSettlementProblem(activity) !== undefined)
      throw new Error("Adoption worktree has live or unsettled check activity; preserve it")
  }
}

function expectedReceiptPath(
  runtime: SettlementRuntime,
  adoption: AdoptionRow,
  phase: AdoptionWorkspaceChecks,
  check: AdoptionCheck,
) {
  return join(
    runtime.dataDirectory,
    "receipts",
    "adoptions",
    adoption.id,
    `${phase.phase}-${check.id}.json`,
  )
}

function assertHeldReceiptPathMatches(
  runtime: SettlementRuntime,
  adoption: AdoptionRow,
  phase: AdoptionWorkspaceChecks,
  check: AdoptionCheck,
  row: AdoptionCheckRow,
) {
  if (row.receipt_path !== expectedReceiptPath(runtime, adoption, phase, check))
    throw new Error("Adoption check receipt path is not runtime-owned; preserve the workspace")
}

function assertRowActivitySettled(
  runtime: SettlementRuntime,
  adoption: AdoptionRow,
  phase: AdoptionWorkspaceChecks,
  row: AdoptionCheckRow,
) {
  const activity = runtime.checkActivity(
    `adoption:${adoption.id}:${phase.phase}:${row.check_id}`,
    operationIdentity(adoption, phase.phase, row),
  )
  if (
    activity &&
    (activity.state !== "completed" || checkSettlementProblem(activity) !== undefined)
  )
    throw new Error("Adoption worktree has live check activity; preserve it")
}

function positiveProcessSettlement(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.state !== "settled" && value.state !== "terminated") return false
  if (value.capability !== "process-group" && value.capability !== "windows-process-tree")
    return false
  return value.capability !== "windows-process-tree" || Number.isSafeInteger(value.rootPID)
}

function phaseNeverStarted(phase: unknown): boolean {
  if (!isRecord(phase) || phase.exitCode !== null || phase.processCleanup !== undefined)
    return false
  return (
    phase.aborted === true || phase.stopCause === "cancelled" || phase.stopCause === "hard-backstop"
  )
}

function phaseSettlementsArePositive(receipt: RunnerCheckReceipt): boolean {
  const phases: unknown = receipt.phases
  if (phases === undefined) return true
  if (!Array.isArray(phases)) return false
  return phases.every((phase) => {
    if (!isRecord(phase)) return false
    return phase.processCleanup === undefined
      ? phaseNeverStarted(phase)
      : positiveProcessSettlement(phase.processCleanup)
  })
}

function receiptProcessTreeSettled(receipt: RunnerCheckReceipt): boolean {
  const mainProcessSettled =
    receipt.processCleanup === undefined
      ? Array.isArray(receipt.phases) && receipt.phases.length > 0
      : positiveProcessSettlement(receipt.processCleanup)
  return (
    mainProcessSettled && phaseSettlementsArePositive(receipt) && checkResourcesSettled(receipt)
  )
}

function readIntendedReceipt(
  runtime: SettlementRuntime,
  adoption: AdoptionRow,
  phase: AdoptionWorkspaceChecks,
  check: AdoptionCheck,
  row: AdoptionCheckRow,
): RunnerCheckReceipt | undefined {
  if (row.receipt_path !== expectedReceiptPath(runtime, adoption, phase, check)) return undefined
  try {
    return checkReceipt(JSON.parse(readFileSync(row.receipt_path, "utf8")) as unknown)
  } catch {
    return undefined
  }
}

function receiptForHeldRow(
  runtime: SettlementRuntime,
  adoption: AdoptionRow,
  phase: AdoptionWorkspaceChecks,
  check: AdoptionCheck,
  row: AdoptionCheckRow,
): RunnerCheckReceipt | undefined {
  if (row.state === "completed") return checkReceipt(parseJson(row.receipt))
  if (row.state === "intended") return readIntendedReceipt(runtime, adoption, phase, check, row)
  if (row.state === "uncertain")
    throw new Error("Adoption worktree check activity is uncertain; preserve it")
  throw new Error("Adoption worktree check state is unknown; preserve it")
}

function assertHeldCheckRowSettled(
  input: CheckRowsInput,
  check: AdoptionCheck,
  row: AdoptionCheckRow,
) {
  const { runtime, adoption, workspace, phase } = input
  assertCheckRowIdentity(runtime, adoption, workspace, phase, check, row)
  assertHeldReceiptPathMatches(runtime, adoption, phase, check, row)
  assertRowActivitySettled(runtime, adoption, phase, row)
  const receipt = receiptForHeldRow(runtime, adoption, phase, check, row)
  if (!receipt || !runtime.adoptionCheckReceiptMatches(receipt, row, check))
    throw new Error("Adoption worktree check receipt is missing or mismatched; preserve it")
  if (!receiptProcessTreeSettled(receipt))
    throw new Error("Adoption worktree check process settlement is unproven; preserve it")
}

function assertHeldCheckRowsSettled(input: CheckRowsInput, rows: AdoptionCheckRow[]) {
  assertCheckDefinitions(input, rows)
  assertPhaseActivitiesSettled(input)
  for (const check of input.phase.checks) {
    const row = rows.find((item) => item.check_id === check.id)
    if (row) assertHeldCheckRowSettled(input, check, row)
  }
}

function assertStrictCheckRowsSettled(input: CheckRowsInput, rows: AdoptionCheckRow[]) {
  assertCheckDefinitions(input, rows)
  const rowsByID = new Map(rows.map((row) => [row.check_id, row]))
  for (const check of input.phase.checks)
    assertStrictCheckRowSettled(input, check, rowsByID.get(check.id))
}

function assertStrictCheckRowSettled(
  input: CheckRowsInput,
  check: AdoptionCheck,
  row: AdoptionCheckRow | undefined,
) {
  if (!row) return
  assertCheckRowInputIdentity(input, check, row)
  const receiptValue = parseJson(row.receipt)
  const receipt = isRecord(receiptValue)
    ? (receiptValue as unknown as RunnerCheckReceipt)
    : undefined
  if (
    row.state === "completed" &&
    receipt &&
    input.runtime.adoptionCheckReceiptMatches(receipt, row, check)
  )
    return
  throw new Error("Adoption worktree check activity is not conclusively complete; preserve it")
}

function assertCheckRowInputIdentity(
  input: CheckRowsInput,
  check: AdoptionCheck,
  row: AdoptionCheckRow,
) {
  if (
    row.adoption_id !== input.adoption.id ||
    row.phase !== input.phase.phase ||
    !input.runtime.adoptionCheckInputMatches(
      input.adoption,
      input.phase.phase,
      check,
      row,
      input.workspace,
      input.phase.artifact,
    )
  )
    throw new Error("Adoption check identity changed; preserve the workspace")
}

function assertCheckRowsSettled(input: CheckRowsInput) {
  const rows = input.runtime.store.adoptionChecks(input.adoption.id, input.phase.phase)
  if (input.strict) assertStrictCheckRowsSettled(input, rows)
  else assertHeldCheckRowsSettled(input, rows)
}

function setupCheckReceipt(receiptValue: unknown): RunnerCheckReceipt | undefined {
  if (!isRecord(receiptValue)) return undefined
  return checkReceipt(receiptValue.check)
}

function setupReceiptMatchesIdentity(
  payload: Record<string, unknown>,
  receipt: RunnerCheckReceipt,
  check: Record<string, unknown>,
) {
  if (!setupPayloadIdentityIsValid(payload)) return false
  return setupReceiptIdentityPairs(payload, receipt, check).every(
    ([actual, expected]) => actual === expected,
  )
}

function setupPayloadIdentityIsValid(payload: Record<string, unknown>) {
  return ["workspace", "artifact", "identity", "environmentIdentity"].every(
    (field) => typeof payload[field] === "string",
  )
}

function setupReceiptIdentityPairs(
  payload: Record<string, unknown>,
  receipt: RunnerCheckReceipt,
  check: Record<string, unknown>,
) {
  return [
    [receipt.id, check.id],
    [receipt.command, check.command],
    [receipt.cwd, payload.workspace],
    [receipt.artifact, payload.artifact],
    [receipt.inputIdentity, payload.identity],
    [receipt.environmentIdentity, payload.environmentIdentity],
  ]
}

function setupReceiptSettled(payload: Record<string, unknown>, receiptValue: unknown) {
  const receipt = setupCheckReceipt(receiptValue)
  const check = isRecord(payload.check) ? payload.check : undefined
  return Boolean(
    receipt &&
    check &&
    setupReceiptMatchesIdentity(payload, receipt, check) &&
    checkResourcesSettled(receipt),
  )
}

function setupEffects(runtime: SettlementRuntime, plan: PlanRow) {
  return runtime.store.effects(plan.id).filter((effect) => effect.kind === "adoption-profile-setup")
}

function assertStrictSetupEffectsSettled(
  runtime: SettlementRuntime,
  plan: PlanRow,
  workspace: string,
) {
  for (const effect of setupEffects(runtime, plan)) {
    const payload = JSON.parse(effect.payload) as { workspace?: unknown }
    if (
      (["intended", "uncertain", "held"].includes(effect.state) || effectSuperseded(effect)) &&
      payload.workspace === workspace
    )
      throw new Error("Adoption profile setup has not conclusively settled; preserve the worktree")
  }
}

function assertSetupPayloadOwned(
  payload: Record<string, unknown>,
  adoption: AdoptionRow,
  workspace: string,
  workspaceArtifacts: ReadonlyMap<string, ReadonlySet<string>>,
) {
  if (payload.workspace === workspace && payload.adoptionID !== adoption.id)
    throw new Error("Adoption profile setup belongs to another adoption; preserve the workspace")
  if (payload.adoptionID !== adoption.id) return
  if (
    typeof payload.workspace !== "string" ||
    typeof payload.artifact !== "string" ||
    !workspaceArtifacts.get(payload.workspace)?.has(payload.artifact)
  )
    throw new Error("Adoption profile setup artifact is not owned by this workspace")
}

function setupActivitySettled(
  runtime: SettlementRuntime,
  effect: Parameters<SettlementRuntime["checkEffectActivity"]>[0],
) {
  const activity = runtime.checkEffectActivity(effect)
  const problem = activity ? checkSettlementProblem(activity) : undefined
  if (activity && (activity.state !== "completed" || problem !== undefined))
    throw new Error("Adoption profile setup has live activity; preserve the worktree")
  return activity?.state === "completed" && problem === undefined
}

function setupFailureSettled(
  payload: Record<string, unknown>,
  adoption: AdoptionRow,
  workspace: string,
  receipt: Record<string, unknown>,
): boolean {
  return (
    setupInstallFailureMatches(payload, adoption, workspace, receipt) ||
    supersededSetupReceiptSettled(payload, receipt)
  )
}

function setupInstallFailureMatches(
  payload: Record<string, unknown>,
  adoption: AdoptionRow,
  workspace: string,
  receipt: Record<string, unknown>,
) {
  if (receipt.installed !== false || typeof receipt.error !== "string" || !isRecord(receipt.setup))
    return false
  return (
    receipt.setup.adoptionID === adoption.id &&
    receipt.setup.workspace === workspace &&
    receipt.setup.artifact === payload.artifact &&
    receipt.setup.identity === payload.identity
  )
}

function supersededSetupReceiptSettled(
  payload: Record<string, unknown>,
  receipt: Record<string, unknown>,
) {
  if (receipt.superseded !== true || !isRecord(receipt.previous)) return false
  const previous = checkReceipt(receipt.previous.check)
  return Boolean(previous && setupReceiptSettled(payload, { check: previous }))
}

function assertSetupEffectOutcome(
  effect: EffectRow,
  payload: Record<string, unknown>,
  adoption: AdoptionRow,
  workspace: string,
  activitySettled: boolean,
) {
  const receipt = parseJson(effect.receipt)
  if (effect.state === "completed") {
    if (setupReceiptSettled(payload, receipt) || activitySettled) return
    throw new Error("Adoption profile setup receipt is not conclusively settled; preserve it")
  }
  if (effect.state === "failed" && isRecord(receipt)) {
    if (setupFailureSettled(payload, adoption, workspace, receipt)) return
    throw new Error("Adoption profile setup failure has no conclusive settlement; preserve it")
  }
  if (activitySettled) return
  throw new Error("Adoption profile setup has not conclusively settled; preserve the worktree")
}

function assertHeldSetupEffect(
  runtime: SettlementRuntime,
  effect: EffectRow,
  adoption: AdoptionRow,
  workspace: string,
  workspaceArtifacts: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const payload = parseJson(effect.payload)
  if (!isRecord(payload))
    throw new Error("Adoption profile setup ownership is unavailable; preserve the workspace")
  assertSetupPayloadOwned(payload, adoption, workspace, workspaceArtifacts)
  if (payload.adoptionID !== adoption.id || payload.workspace !== workspace) return
  const activitySettled = setupActivitySettled(runtime, effect)
  assertSetupEffectOutcome(effect, payload, adoption, workspace, activitySettled)
}

function assertHeldSetupEffectsSettled(input: {
  runtime: SettlementRuntime
  plan: PlanRow
  adoption: AdoptionRow
  workspace: string
  workspaceArtifacts: ReadonlyMap<string, ReadonlySet<string>>
}) {
  for (const effect of setupEffects(input.runtime, input.plan))
    assertHeldSetupEffect(
      input.runtime,
      effect,
      input.adoption,
      input.workspace,
      input.workspaceArtifacts,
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
    assertStrictSetupEffectsSettled(input.runtime, input.plan, input.workspace)
    return
  }
  assertHeldSetupEffectsSettled(input)
}

function adoptionWorkspaceArtifacts(adoption: AdoptionRow) {
  const artifacts = new Map<string, Set<string>>()
  for (const [workspace, artifact] of [
    [adoption.task_workspace, adoption.descendant_commit],
    [adoption.combined_workspace, adoption.combined_artifact],
  ] as const) {
    if (!workspace || !artifact) continue
    const ownedArtifacts = artifacts.get(workspace) ?? new Set<string>()
    ownedArtifacts.add(artifact)
    artifacts.set(workspace, ownedArtifacts)
  }
  return artifacts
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
  const strict = !input.allowUnstartedChecks
  assertSetupEffectsSettled({
    ...input,
    workspaceArtifacts: adoptionWorkspaceArtifacts(input.adoption),
    strict,
  })
  for (const phase of input.phases) {
    assertCheckRowsSettled({
      ...input,
      strict,
      phase,
    })
  }
}
