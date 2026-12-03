import { recordCompletedReview } from "../../test/integration-review/fixture.ts"
import { expect, test } from "bun:test"
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { validProposal } from "../../test/proposal.ts"
import { fingerprint } from "../identity.ts"
import { TaskRuntime } from "./runtime.ts"
import { RunnerStore } from "./store.ts"
import { git, verificationEnvironmentIdentity } from "./artifacts.ts"
import type { RunnerCheckReceipt } from "./artifacts.ts"
import { proofForArtifact } from "./integration-proof.ts"
import { recordIntegration } from "./integration/record.ts"
import { acceptedIntegrationSource } from "./integration/accepted-source.ts"
import { integrationTaskSources } from "./integration/task-sources.ts"
import { prepareReviewLanding } from "./integration-review/gate.ts"
import { IntegrationReviewStore } from "./integration-review/store.ts"
import { activateRevision } from "../projects/profile-store.ts"
import { parseProfile } from "../projects/profile.ts"
import { registerProject, sameProject } from "../project-key.ts"
import { RetainedVerificationSchema } from "./retained-verification/schema.ts"
import {
  forgetVerificationActivity,
  startVerificationActivity,
  verificationActivitiesForDatabase,
  verificationActivityKey,
} from "./verification-activities.ts"
import { summarizeCheckReceipt } from "./runtime-helpers.ts"
import { fixture, type TestFixture } from "../../test/adoption-isolated-candidate/runner-fixture.ts"
import {
  adoptionCommand,
  isolatedCandidate,
  strand,
  waitForAdoptionCondition,
  waitForAdoptionState,
  workingFileBytes,
} from "../../test/adoption-isolated-candidate/lifecycle-support.ts"

async function drive(runtime: TaskRuntime, count = 3) {
  for (let index = 0; index < count; index++) await runtime.tick()
}

function trackedHistory(f: TestFixture) {
  return {
    transitions: f.store
      .activity(f.planID, f.task.id)
      .filter((entry) => ["ARTIFACT_ACCEPTED", "TASK_INTEGRATION_RECORDED"].includes(entry.event))
      .map((entry) => [entry.event, entry.payload]),
    evidence: f.store.atomic((db) =>
      db.query("SELECT * FROM runner_evidence WHERE plan_id=? ORDER BY id").all(f.planID),
    ),
    receipts: f.store
      .effects(f.planID)
      .filter(
        (effect) => effect.kind.startsWith("verify:") || effect.kind.startsWith("graph-verify:"),
      )
      .map((effect) => [effect.id, effect.state, effect.receipt]),
  }
}

function outboxHistory(f: TestFixture) {
  return f.store.atomic((db) =>
    db
      .query<{ id: string; payload: string; resume: number; metadata: string | null }, [string]>(
        "SELECT id,payload,resume,metadata FROM runner_outbox WHERE plan_id=? ORDER BY rowid",
      )
      .all(f.planID),
  )
}

function expectOutboxPreserved(f: TestFixture, before: ReturnType<typeof outboxHistory>) {
  const current = new Map(outboxHistory(f).map((row) => [row.id, row]))
  for (const row of before) expect(current.get(row.id)).toEqual(row)
}

function landCandidate(f: TestFixture, oldArtifact: string) {
  git(f.root, ["merge", "--ff-only", oldArtifact])
  writeFileSync(join(f.root, "result.txt"), "good\n")
  git(f.root, ["add", "result.txt"])
  git(f.root, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "commit",
    "-m",
    "reviewed descendant fix",
  ])
  return git(f.root, ["rev-parse", "HEAD"])
}

function recordRetainedQualification(
  f: TestFixture,
  attempt: NonNullable<ReturnType<RunnerStore["attempt"]>>,
  artifact: string,
  state: "accepted" | "failed",
  createdAt: number,
) {
  const plan = f.store.plan(f.planID)!
  const operation = RetainedVerificationSchema.parse({
    schemaVersion: 1,
    id: crypto.randomUUID(),
    projectID: f.task.provenance.projectID,
    projectDirectory: f.root,
    planID: f.planID,
    planRevision: plan.revision,
    owner: "owner",
    taskID: f.task.id,
    taskRevision: f.task.revision,
    attemptID: attempt.id,
    originalSessionID: attempt.session_id,
    originalMessageID: attempt.message_id,
    originalWorkspace: attempt.workspace,
    artifact,
    external: {
      previousArtifact: attempt.artifact!,
      pause: { reason: "Retained source precedence", untilPlans: [] },
      changes: [],
    },
    taskWorkspace: null,
    taskWorkspaceState: null,
    environmentIdentity: "fixture",
    reason: "Exercise current qualification precedence",
    state,
    failureReason: state === "failed" ? "Check failed" : null,
    cleanupState: "complete",
    createdAt,
    updatedAt: createdAt,
  })
  f.store.atomic((db) => {
    db.query(
      `INSERT INTO runner_retained_verifications(
           id,project_directory,plan_id,task_id,state,payload,cleanup_pending
         ) VALUES(?,?,?,?,?,?,0)`,
    ).run(
      operation.id,
      operation.projectDirectory,
      operation.planID,
      operation.taskID,
      operation.state,
      JSON.stringify(operation),
    )
    f.store.record(f.planID, f.task.id, "RETAINED_VERIFICATION_REQUESTED", {
      operationID: operation.id,
      taskRevision: operation.taskRevision,
      attemptID: operation.attemptID,
      artifact,
      owner: operation.owner,
      requestID: operation.id,
    })
    const request = f.store.latestTransitionEntry(
      f.planID,
      f.task.id,
      "RETAINED_VERIFICATION_REQUESTED",
    )!
    db.query("UPDATE runner_transitions SET created_at=? WHERE id=?").run(createdAt, request.id)
  })
  return operation
}

function reserveActiveWriter(f: TestFixture, writeScope: string[], label: string) {
  const taskID = crypto.randomUUID()
  const proposal = validProposal()
  proposal.writeScope = writeScope
  const task = f.repository.insert({
    schemaVersion: 1,
    id: taskID,
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: {
      projectID: "project",
      projectDirectory: f.root,
      workspaceDirectory: f.root,
      sessionID: "owner",
      startingRevision: { kind: "git", commit: f.base },
    },
    proposal,
  })
  const receipt = f.store.submit(
    {
      ...f.planInput,
      requestID: `active-writer-${label}`,
      nodes: [{ taskID: task.id, revision: 1 as const }],
      integrationOrder: [task.id],
    },
    "owner",
  )
  const writerPlan = f.store.plan(receipt.planID)!
  const attemptID = crypto.randomUUID()
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_attempts(
           id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,artifact,
           policy,state,started_at,token_count,tool_count,retry_count,cost
         ) VALUES(?,?,?,?,?,?,?,?,NULL,?,'running',?,NULL,0,0,NULL)`,
      )
      .run(
        attemptID,
        writerPlan.id,
        task.id,
        1,
        `session-${label}`,
        `message-${label}`,
        join(f.data, `worktree-${label}`),
        f.base,
        JSON.stringify({ source: f.base, model: { providerID: "fixture", id: "worker" } }),
        Date.now(),
      ),
  )
  return { task, plan: writerPlan, attemptID }
}

async function integratePlan(f: TestFixture) {
  const plan = f.store.plan(f.planID)!
  const review = await recordCompletedReview(f.store, {
    planID: f.planID,
    artifact: plan.artifact!,
    targetBranch: "main",
    projectID: f.runtime.projectID,
  })
  for (const node of f.store.nodes(f.planID).filter((item) => item.state === "accepted"))
    expect(
      review.participants.find((participant) => participant.taskID === node.task_id),
    ).toMatchObject({
      artifact: node.artifact,
      attemptID: null,
      baseCommit: null,
    })
  await f.runtime.command(
    {
      requestID: "integrate-adopted-plan",
      planID: f.planID,
      action: "integrated",
      artifact: plan.artifact!,
      targetBranch: "main",
      reason: "Reviewed and integrated the fresh combined acceptance",
    },
    "owner",
  )
  await drive(f.runtime, 4)
  return review
}

async function landedAdoptionForCleanup(options: { collisionAdjusted?: boolean } = {}) {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requestedWorkspaces = new Map<string, string>()
  if (options.collisionAdjusted) {
    const createWorktree = f.host.worktree.bind(f.host)
    f.host.worktree = async ({ directory, base }) => {
      if (!directory.includes("adoption-") || [...requestedWorkspaces.values()].includes(directory))
        return createWorktree({ directory, base })
      const collisionAdjusted = `${directory}-native-collision`
      const actual = await createWorktree({ directory: collisionAdjusted, base })
      requestedWorkspaces.set(directory, actual)
      return actual
    }
  }
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  const adoption = f.store.adoption(requested.adoptionID)!
  const workspaces = [adoption.task_workspace, adoption.combined_workspace]
  if (workspaces.some((workspace) => !workspace))
    throw new Error("Fixture adoption did not create both verification workspaces")
  const ownedWorkspaces = workspaces as [string, string]
  await integratePlan(f)
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
  for (const workspace of ownedWorkspaces) {
    const creation = f.store.effects(f.planID).find((effect) => {
      if (!effect.kind.startsWith("adoption-")) return false
      try {
        return JSON.parse(effect.receipt ?? "null").workspace === workspace
      } catch {
        return false
      }
    })
    if (!creation) throw new Error("Fixture adoption worktree has no creation effect")
    const receipt = JSON.parse(creation.receipt!) as { base: string }
    const created = await f.host.worktree({
      directory: workspace,
      base: receipt.base,
    })
    expect(created).toBe(workspace)
    const removal = f.store
      .effects(f.planID)
      .find(
        (effect) =>
          effect.kind === "worktree-remove" && JSON.parse(effect.payload).workspace === workspace,
      )
    if (!removal) throw new Error("Fixture adoption worktree has no removal effect")
    f.store.atomic((db) => {
      db.query("DELETE FROM runner_effect_observations WHERE effect_id=?").run(removal.id)
      db.query("DELETE FROM runner_effects WHERE id=?").run(removal.id)
    })
  }
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_plans SET state='cleanup-blocked',reason='Legacy held adoption cleanup fixture' WHERE id=?",
      )
      .run(f.planID),
  )
  const landingReceipts = f.store.repository.read((db) =>
    db
      .query<{ payload: string }, [string]>(
        "SELECT payload FROM runner_transitions WHERE plan_id=? AND task_id IS NULL AND event='INTEGRATION_RECORDED' ORDER BY id",
      )
      .all(f.planID)
      .map((entry) => entry.payload),
  )
  const observationByWorkspace = new Map<
    string,
    { state: "settled" } | { state: "unsettled"; reason: string }
  >()
  f.host.observeWorktreeActivity = async (workspace) =>
    observationByWorkspace.get(workspace) ?? { state: "settled" }
  const removeWorktree = f.host.removeWorktree.bind(f.host)
  const removeCalls: string[] = []
  f.host.removeWorktree = async (directory) => {
    if (ownedWorkspaces.includes(directory)) removeCalls.push(directory)
    await removeWorktree(directory)
  }
  return {
    f,
    adoptionID: requested.adoptionID,
    workspaces: ownedWorkspaces,
    removeCalls,
    landingReceipts,
    observationByWorkspace,
    requestedWorkspaces,
  }
}

function seedHeldAdoption(f: TestFixture, adoptionID: string) {
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_adoptions SET state='held',hold_reason='Historical held adoption retained after landing' WHERE id=?",
      )
      .run(adoptionID),
  )
}

function seedSettledFailureAndUnstartedCheck(f: TestFixture, adoptionID: string) {
  const taskCheck = f.store
    .adoptionChecks(adoptionID, "task")
    .find((row) => row.check_id === "task-check")
  if (!taskCheck?.receipt) throw new Error("Fixture task check has no completed receipt")
  const failedReceipt = { ...JSON.parse(taskCheck.receipt), exitCode: 7 }
  f.store.atomic((db) => {
    db.query(
      "UPDATE runner_adoption_checks SET receipt=? WHERE adoption_id=? AND phase='task' AND check_id='task-check'",
    ).run(JSON.stringify(failedReceipt), adoptionID)
    db.query(
      "DELETE FROM runner_adoption_checks WHERE adoption_id=? AND phase='combined' AND check_id='combined-check'",
    ).run(adoptionID)
  })
}

async function retryIntegratedCleanup(f: TestFixture) {
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'cleaning'),reason=NULL WHERE id=? AND state='cleanup-blocked'",
      )
      .run(f.planID),
  )
  await drive(f.runtime, 4)
}

type HeldCleanupScenario = Awaited<ReturnType<typeof landedAdoptionForCleanup>> & {
  target: string
  removalCount: () => number
  adoptionBeforeCleanup: ReturnType<RunnerStore["adoption"]>
  checkRowsBeforeCleanup: ReturnType<RunnerStore["adoptionChecks"]>
  nodeRowsBeforeCleanup: Array<
    Pick<ReturnType<RunnerStore["nodes"]>[number], "task_id" | "state" | "artifact">
  >
  taskCheckCount: number
  combinedCheckCount: number
  failedReceipt: RunnerCheckReceipt
}

function logLength(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8").length : 0
}

async function heldCleanupScenario(
  options: { collisionAdjusted?: boolean } = {},
): Promise<HeldCleanupScenario> {
  const context = await landedAdoptionForCleanup(options)
  const { f, adoptionID, workspaces, removeCalls } = context
  seedHeldAdoption(f, adoptionID)
  seedSettledFailureAndUnstartedCheck(f, adoptionID)
  const target = workspaces[0]
  const checkRowsBeforeCleanup = f.store.adoptionChecks(adoptionID)
  const taskRow = checkRowsBeforeCleanup.find((row) => row.check_id === "task-check")!
  const failedReceipt = { ...JSON.parse(taskRow.receipt!), exitCode: 7 }
  return {
    ...context,
    target,
    removalCount: () => removeCalls.filter((workspace) => workspace === target).length,
    adoptionBeforeCleanup: f.store.adoption(adoptionID),
    checkRowsBeforeCleanup,
    nodeRowsBeforeCleanup: f.store.nodes(f.planID).map(({ task_id, state, artifact }) => ({
      task_id,
      state,
      artifact,
    })),
    taskCheckCount: logLength(f.taskLog),
    combinedCheckCount: logLength(f.graphLog),
    failedReceipt,
  }
}

async function expectCleanupBlocked(scenario: HeldCleanupScenario, reason: string) {
  scenario.removeCalls.length = 0
  await retryIntegratedCleanup(scenario.f)
  expect(scenario.removalCount()).toBe(0)
  expect(scenario.f.store.plan(scenario.f.planID)?.reason).toContain(reason)
  expect(existsSync(scenario.target)).toBe(true)
}

async function assertNativeActivityBlocksCleanup(scenario: HeldCleanupScenario) {
  scenario.observationByWorkspace.set(scenario.target, {
    state: "unsettled",
    reason: "native session is still active in the adoption worktree",
  })
  await expectCleanupBlocked(scenario, "native session")
}

function checkActivitiesFor(f: TestFixture) {
  return (
    f.runtime as unknown as {
      checkActivities: {
        checkActivity(id: string, identity: unknown): unknown
        checkEffectActivity(effect: { id: string; payload: string }): unknown
      }
    }
  ).checkActivities
}

async function assertRunningCheckActivityBlocksCleanup(scenario: HeldCleanupScenario) {
  scenario.observationByWorkspace.set(scenario.target, { state: "settled" })
  const activities = checkActivitiesFor(scenario.f)
  const observe = activities.checkActivity
  activities.checkActivity = (id, identity) =>
    id === `adoption:${scenario.adoptionID}:task:task-check`
      ? { state: "running" }
      : observe.call(activities, id, identity)
  try {
    await expectCleanupBlocked(scenario, "live check activity")
  } finally {
    activities.checkActivity = observe
  }
}

async function assertUncertainCheckRowBlocksCleanup(scenario: HeldCleanupScenario) {
  scenario.f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_adoption_checks SET state='uncertain',receipt=NULL WHERE adoption_id=? AND phase='task' AND check_id='task-check'",
      )
      .run(scenario.adoptionID),
  )
  await expectCleanupBlocked(scenario, "uncertain")
  scenario.f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_adoption_checks SET state='completed',receipt=? WHERE adoption_id=? AND phase='task' AND check_id='task-check'",
      )
      .run(JSON.stringify(scenario.failedReceipt), scenario.adoptionID),
  )
}

function setupPayload(scenario: HeldCleanupScenario, identity: string) {
  const adoption = scenario.f.store.adoption(scenario.adoptionID)!
  return {
    adoptionID: scenario.adoptionID,
    workspace: scenario.target,
    artifact:
      scenario.target === adoption.task_workspace
        ? adoption.descendant_commit
        : adoption.combined_artifact,
    identity,
    environmentIdentity: identity,
    check: { id: "adoption-profile-setup", command: "true" },
  }
}

function insertSetupEffect(
  scenario: HeldCleanupScenario,
  effectID: string,
  state: "uncertain" | "completed",
  payload: unknown,
  receipt: unknown,
) {
  scenario.f.store.atomic((db) =>
    db
      .query("INSERT INTO runner_effects VALUES(?,?,?,?,?,?,?,?,1)")
      .run(
        effectID,
        scenario.f.planID,
        scenario.f.task.id,
        null,
        "adoption-profile-setup",
        state,
        JSON.stringify(payload),
        receipt === null ? null : JSON.stringify(receipt),
      ),
  )
}

function deleteSetupEffect(scenario: HeldCleanupScenario, effectID: string) {
  scenario.f.store.atomic((db) => db.query("DELETE FROM runner_effects WHERE id=?").run(effectID))
}

async function assertUncertainSetupBlocksCleanup(scenario: HeldCleanupScenario) {
  const effectID = crypto.randomUUID()
  insertSetupEffect(scenario, effectID, "uncertain", setupPayload(scenario, "uncertain"), null)
  await expectCleanupBlocked(scenario, "setup")
  deleteSetupEffect(scenario, effectID)
}

async function assertRunningSetupActivityBlocksCleanup(scenario: HeldCleanupScenario) {
  const effectID = crypto.randomUUID()
  const payload = setupPayload(scenario, "active")
  const receipt = {
    check: {
      id: payload.check.id,
      command: payload.check.command,
      cwd: scenario.target,
      artifact: payload.artifact,
      inputIdentity: payload.identity,
      environmentIdentity: payload.environmentIdentity,
      timedOut: false,
      exitCode: 0,
    },
  }
  insertSetupEffect(scenario, effectID, "completed", payload, receipt)
  const activities = checkActivitiesFor(scenario.f)
  const observe = activities.checkEffectActivity
  activities.checkEffectActivity = (effect) =>
    effect.id === effectID ? { state: "running" } : observe.call(activities, effect)
  try {
    await expectCleanupBlocked(scenario, "live activity")
  } finally {
    activities.checkEffectActivity = observe
    deleteSetupEffect(scenario, effectID)
  }
}

async function assertDirtyWorkspaceBlocksCleanup(scenario: HeldCleanupScenario) {
  const dirtyFile = join(scenario.target, "unreviewed-cleanup.txt")
  writeFileSync(dirtyFile, "preserve dirty adoption work")
  try {
    await expectCleanupBlocked(scenario, "dirty")
    expect(readFileSync(dirtyFile, "utf8")).toBe("preserve dirty adoption work")
  } finally {
    rmSync(dirtyFile)
  }
}

async function assertWrongWorkspaceOwnerBlocksCleanup(scenario: HeldCleanupScenario) {
  const adoption = scenario.f.store.adoption(scenario.adoptionID)!
  const workspaceColumn =
    scenario.target === adoption.task_workspace ? "task_workspace" : "combined_workspace"
  scenario.f.store.atomic((db) =>
    db
      .query(`UPDATE runner_adoptions SET ${workspaceColumn}=? WHERE id=?`)
      .run(`${scenario.target}.wrong-owner`, scenario.adoptionID),
  )
  try {
    await expectCleanupBlocked(scenario, "eligible adoption")
  } finally {
    scenario.f.store.atomic((db) =>
      db
        .query(`UPDATE runner_adoptions SET ${workspaceColumn}=? WHERE id=?`)
        .run(scenario.target, scenario.adoptionID),
    )
  }
}

async function assertUncontainedTargetHeadBlocksCleanup(scenario: HeldCleanupScenario) {
  const workspaceHead = git(scenario.target, ["rev-parse", "HEAD"])
  const landing = JSON.parse(scenario.landingReceipts.at(-1)!) as { branch: string; head: string }
  const targetRef = `refs/heads/${landing.branch}`
  const currentTargetHead = git(scenario.f.root, ["rev-parse", "--verify", targetRef])
  const displacedTargetHead = git(scenario.f.root, ["rev-parse", "--verify", `${landing.head}^`])
  expect(git(scenario.f.root, ["merge-base", "--is-ancestor", workspaceHead, landing.head])).toBe(
    "",
  )
  expect(() =>
    git(scenario.f.root, ["merge-base", "--is-ancestor", workspaceHead, displacedTargetHead]),
  ).toThrow()
  git(scenario.f.root, ["update-ref", targetRef, displacedTargetHead])
  try {
    await expectCleanupBlocked(scenario, "unmerged commits")
  } finally {
    git(scenario.f.root, ["update-ref", targetRef, currentTargetHead])
  }
}

async function assertFinalObservationRewindBlocksCleanup(scenario: HeldCleanupScenario) {
  const landing = JSON.parse(scenario.landingReceipts.at(-1)!) as { branch: string; head: string }
  const targetRef = `refs/heads/${landing.branch}`
  const originalTargetHead = git(scenario.f.root, ["rev-parse", "--verify", targetRef])
  const rewoundTargetHead = git(scenario.f.root, ["rev-parse", "--verify", `${landing.head}^`])
  const observe = scenario.f.host.observeWorktreeActivity
  if (!observe) throw new Error("Fixture has no native worktree observer")
  let targetObservations = 0
  scenario.f.host.observeWorktreeActivity = async (workspace) => {
    if (workspace === scenario.target && ++targetObservations === 3)
      git(scenario.f.root, ["update-ref", targetRef, rewoundTargetHead])
    return observe.call(scenario.f.host, workspace)
  }
  try {
    await expectCleanupBlocked(scenario, "unmerged commits")
    expect(targetObservations).toBe(3)
    expect(git(scenario.f.root, ["rev-parse", "--verify", targetRef])).toBe(rewoundTargetHead)
  } finally {
    git(scenario.f.root, ["update-ref", targetRef, originalTargetHead])
    scenario.f.host.observeWorktreeActivity = observe
  }
}

async function assertUnmergedWorkspaceBlocksCleanup(scenario: HeldCleanupScenario) {
  const workspaceHead = git(scenario.target, ["rev-parse", "HEAD"])
  writeFileSync(join(scenario.target, "uncontained-cleanup.txt"), "unmerged content")
  git(scenario.target, ["add", "uncontained-cleanup.txt"])
  git(scenario.target, ["commit", "-m", "Uncontained adoption cleanup fixture"])
  try {
    await expectCleanupBlocked(scenario, "unmerged commits")
  } finally {
    git(scenario.target, ["reset", "--hard", workspaceHead])
  }
}

function expectHeldCleanupOutcomePreserved(scenario: HeldCleanupScenario) {
  const { f, adoptionID, workspaces, landingReceipts } = scenario
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
  expect(f.store.adoption(adoptionID)).toEqual(scenario.adoptionBeforeCleanup)
  expect(f.store.adoptionChecks(adoptionID)).toEqual(scenario.checkRowsBeforeCleanup)
  expect(
    f.store.nodes(f.planID).map(({ task_id, state, artifact }) => ({ task_id, state, artifact })),
  ).toEqual(scenario.nodeRowsBeforeCleanup)
  expect(
    f.store.repository.read((db) =>
      db
        .query<{ payload: string }, [string]>(
          "SELECT payload FROM runner_transitions WHERE plan_id=? AND task_id IS NULL AND event='INTEGRATION_RECORDED' ORDER BY id",
        )
        .all(f.planID)
        .map((entry) => entry.payload),
    ),
  ).toEqual(landingReceipts)
  expect(existsSync(scenario.target)).toBe(false)
  expect(existsSync(workspaces[1]) && !scenario.removeCalls.includes(workspaces[1])).toBe(false)
  expect(
    f.store.adoptionChecks(adoptionID, "combined").some((row) => row.check_id === "combined-check"),
  ).toBe(false)
  expect(logLength(f.taskLog)).toBe(scenario.taskCheckCount)
  expect(logLength(f.graphLog)).toBe(scenario.combinedCheckCount)
}

test("post-landing cleanup removes held adoption worktrees after settled failures and preserves outcomes", async () => {
  const scenario = await heldCleanupScenario()
  await assertNativeActivityBlocksCleanup(scenario)
  await assertRunningCheckActivityBlocksCleanup(scenario)
  await assertUncertainCheckRowBlocksCleanup(scenario)
  await assertUncertainSetupBlocksCleanup(scenario)
  await assertRunningSetupActivityBlocksCleanup(scenario)
  await assertDirtyWorkspaceBlocksCleanup(scenario)
  await assertWrongWorkspaceOwnerBlocksCleanup(scenario)
  await assertUncontainedTargetHeadBlocksCleanup(scenario)
  await assertUnmergedWorkspaceBlocksCleanup(scenario)
  await retryIntegratedCleanup(scenario.f)
  expectHeldCleanupOutcomePreserved(scenario)
})

test("held adoption cleanup rechecks current containment after its final native observation", async () => {
  const scenario = await heldCleanupScenario()
  await assertFinalObservationRewindBlocksCleanup(scenario)
  await retryIntegratedCleanup(scenario.f)
  expectHeldCleanupOutcomePreserved(scenario)
})

test("held adoption cleanup waits for authoritative daemon inventory after an older host", async () => {
  const scenario = await heldCleanupScenario()
  const { f, target } = scenario
  const observe = f.host.observeWorktreeActivity!
  f.host.observeWorktreeActivity = async (workspace) => {
    if (workspace === target)
      throw new Error("Native daemon shell directory inventory is unavailable (HTTP 404)")
    return observe.call(f.host, workspace)
  }
  await expectCleanupBlocked(scenario, "inventory is unavailable (HTTP 404)")
  f.host.observeWorktreeActivity = observe
  await retryIntegratedCleanup(f)
  expectHeldCleanupOutcomePreserved(scenario)
})

test("held adoption cleanup does not remove a checkout restored during missing-path reconciliation", async () => {
  const scenario = await heldCleanupScenario()
  const { f, target } = scenario
  writeFileSync(join(target, "restored.txt"), "unmerged work")
  git(target, ["add", "restored.txt"])
  git(target, ["commit", "-m", "Uncontained work in restored checkout"])
  const moved = `${target}.temporarily-moved`
  renameSync(target, moved)
  const observe = f.host.observeWorktreeActivity!
  f.host.observeWorktreeActivity = async (workspace) => {
    if (workspace === target && existsSync(moved)) renameSync(moved, target)
    return observe.call(f.host, workspace)
  }
  try {
    await expectCleanupBlocked(scenario, "unmerged commits")
    expect(readFileSync(join(target, "restored.txt"), "utf8")).toBe("unmerged work")
  } finally {
    if (existsSync(moved)) renameSync(moved, target)
    f.host.observeWorktreeActivity = observe
  }
})

test("held adoption cleanup removes the native-returned collision-adjusted workspaces", async () => {
  const scenario = await heldCleanupScenario({ collisionAdjusted: true })
  await retryIntegratedCleanup(scenario.f)

  expect(scenario.requestedWorkspaces.size).toBe(2)
  for (const [requested, returned] of scenario.requestedWorkspaces) {
    const creation = scenario.f.store.effects(scenario.f.planID).find((effect) => {
      if (!effect.kind.startsWith("adoption-")) return false
      try {
        return JSON.parse(effect.receipt ?? "null").workspace === returned
      } catch {
        return false
      }
    })
    if (!creation) throw new Error("Collision-adjusted workspace has no creation receipt")
    expect(JSON.parse(creation.payload).workspace).toBe(requested)
    expect(JSON.parse(creation.receipt!).workspace).toBe(returned)
    expect(scenario.removeCalls).toContain(returned)
    expect(scenario.f.events).toContain(`remove:${returned}`)
    expect(scenario.f.events).not.toContain(`remove:${requested}`)
  }
  expect(scenario.f.store.plan(scenario.f.planID)?.state).toBe("integrated")
  expect(scenario.f.store.adoption(scenario.adoptionID)?.state).toBe("held")
})

test("post-landing cleanup recovers an intended adoption check from its exact settled receipt file", async () => {
  const { f, adoptionID, workspaces, removeCalls, landingReceipts } =
    await landedAdoptionForCleanup()
  seedHeldAdoption(f, adoptionID)
  const target = workspaces[0]
  const row = f.store
    .adoptionChecks(adoptionID, "task")
    .find((check) => check.check_id === "task-check")
  if (!row?.receipt) throw new Error("Fixture task check has no stored receipt")
  const receipt = JSON.parse(readFileSync(row.receipt_path, "utf8")) as RunnerCheckReceipt
  const expectedPath = join(
    f.runtime.dataDirectory,
    "receipts",
    "adoptions",
    adoptionID,
    "task-task-check.json",
  )
  expect(row.receipt_path).toBe(expectedPath)
  expect(receipt.processCleanup).toMatchObject({ state: "settled", capability: "process-group" })

  const adoptionBeforeCleanup = f.store.adoption(adoptionID)
  const nodeRowsBeforeCleanup = f.store.nodes(f.planID).map(({ task_id, state, artifact }) => ({
    task_id,
    state,
    artifact,
  }))
  const taskCheckCount = readFileSync(f.taskLog, "utf8").length
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_adoption_checks SET state='intended',receipt=NULL WHERE adoption_id=? AND phase='task' AND check_id='task-check'",
      )
      .run(adoptionID),
  )
  const intendedRows = f.store.adoptionChecks(adoptionID)

  const unprovenReceipt = {
    ...receipt,
    processCleanup: undefined,
    ...(receipt.phases
      ? {
          phases: receipt.phases.map((phase) => ({
            ...phase,
            processCleanup: undefined,
          })),
        }
      : {}),
  }
  writeFileSync(row.receipt_path, JSON.stringify(unprovenReceipt))
  removeCalls.length = 0
  await retryIntegratedCleanup(f)
  expect(removeCalls).not.toContain(target)
  expect(existsSync(target)).toBe(true)
  expect(f.store.plan(f.planID)?.reason).toContain("process settlement is unproven")
  expect(f.store.adoption(adoptionID)).toEqual(adoptionBeforeCleanup)
  expect(f.store.adoptionChecks(adoptionID)).toEqual(intendedRows)

  writeFileSync(row.receipt_path, JSON.stringify(receipt))
  await retryIntegratedCleanup(f)

  expect(f.store.plan(f.planID)?.state).toBe("integrated")
  expect(f.store.adoption(adoptionID)).toEqual(adoptionBeforeCleanup)
  expect(f.store.adoptionChecks(adoptionID)).toEqual(intendedRows)
  expect(
    f.store.nodes(f.planID).map(({ task_id, state, artifact }) => ({ task_id, state, artifact })),
  ).toEqual(nodeRowsBeforeCleanup)
  expect(
    f.store.repository.read((db) =>
      db
        .query<{ payload: string }, [string]>(
          "SELECT payload FROM runner_transitions WHERE plan_id=? AND task_id IS NULL AND event='INTEGRATION_RECORDED' ORDER BY id",
        )
        .all(f.planID)
        .map((entry) => entry.payload),
    ),
  ).toEqual(landingReceipts)
  expect(existsSync(target)).toBe(false)
  expect(readFileSync(f.taskLog, "utf8").length).toBe(taskCheckCount)
})

test("post-landing held adoption cleanup waits for an active check whose row is missing", async () => {
  const { f, adoptionID, workspaces, removeCalls } = await landedAdoptionForCleanup()
  seedHeldAdoption(f, adoptionID)
  const target = workspaces[0]
  const startedCheck = f.store
    .adoptionChecks(adoptionID, "task")
    .find((row) => row.check_id === "task-check")
  if (!startedCheck?.receipt) throw new Error("Fixture task check has no settled receipt")
  const receipt = JSON.parse(startedCheck.receipt) as RunnerCheckReceipt
  f.store.atomic((db) =>
    db
      .query(
        "DELETE FROM runner_adoption_checks WHERE adoption_id=? AND phase='task' AND check_id='task-check'",
      )
      .run(adoptionID),
  )

  const activityID = `adoption:${adoptionID}:task:task-check`
  const activityIdentity = fingerprint({
    adoptionID,
    phase: "task",
    checkID: "task-check",
    inputFingerprint: startedCheck.input_fingerprint,
    workspace: startedCheck.workspace,
    artifact: startedCheck.artifact,
    receiptPath: startedCheck.receipt_path,
  })
  let completeActivity!: (receipt: RunnerCheckReceipt) => void
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => (markStarted = resolve))
  const activity = startVerificationActivity({
    databasePath: f.repository.path,
    key: verificationActivityKey(f.repository.path, activityID),
    identity: activityIdentity,
    owner: "owner",
    metadata: {
      kind: "adoption",
      projectDirectory: f.root,
      planID: f.planID,
      activityID,
      adoptionID,
      phase: "task",
      checkID: "task-check",
    },
    run: () =>
      new Promise((resolve) => {
        completeActivity = resolve
        markStarted()
      }),
    summarize: summarizeCheckReceipt,
  }).activity
  await started
  try {
    await retryIntegratedCleanup(f)
    expect(removeCalls.includes(target)).toBe(false)
    expect(existsSync(target)).toBe(true)

    completeActivity(receipt)
    await activity.settled
    await retryIntegratedCleanup(f)
    expect(removeCalls.includes(target)).toBe(true)
    expect(existsSync(target)).toBe(false)
    expect(f.store.plan(f.planID)?.state).toBe("integrated")
  } finally {
    if (activity.state === "running") {
      completeActivity(receipt)
      await activity.settled
    }
    forgetVerificationActivity(activity.key, activity.identity)
  }
})

test("failed/READY task adopts only after fresh checks, including receipt recovery", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  f.store.move(f.planID, f.task.id, "RETRY", "Requeued without starting another worker")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("ready")
  const oldHistory = trackedHistory(f)
  const oldOutcomes = outboxHistory(f)
  const candidate = landCandidate(f, node.artifact!)
  f.loseNextWorktreeResponse = true
  const command = adoptionCommand(f, attempt.id, node.artifact!, candidate)
  const readsBeforeAdoption = f.sessionReads.length
  const instructionWritesBeforeAdoption = f.instructionWrites.length
  const requested = (await f.runtime.command(command, "owner")) as { adoptionID: string }
  expect(
    f.sessionReads
      .slice(readsBeforeAdoption)
      .some((read) => read.id === attempt.session_id && read.messages),
  ).toBe(true)
  expect(await f.runtime.command(command, "owner")).toEqual(requested)
  await expect(
    f.runtime.command({ ...command, reason: "changed payload" }, "owner"),
  ).rejects.toThrow("Request identity conflict")
  expect(f.store.execution(f.task.id)).toMatchObject({ state: "blocked" })
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  const countsBefore = f.events.filter((event) => /^(create|prompt):/.test(event)).length

  await f.runtime.tick()
  const uncertain = f.store
    .effects(f.planID)
    .find((effect) => effect.kind === "adoption-task-worktree")!
  expect(uncertain.state).toBe("uncertain")
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("pending")
  const worktreeCount = f.events.filter((event) => event.startsWith("worktree:")).length
  await f.reopen()
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  const taskWorkspace = JSON.parse(uncertain.payload).workspace
  expect(f.events.filter((event) => event === `worktree:${taskWorkspace}`)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("worktree:")).length).toBe(worktreeCount + 1)
  const adoption = f.store.adoption(requested.adoptionID)!
  expect(adoption.state).toBe("accepted")
  expect(adoption.task_workspace).not.toBeNull()
  expect(adoption.combined_workspace).not.toBeNull()
  expect(f.store.adoptionChecks(adoption.id).every((check) => check.state === "completed")).toBe(
    true,
  )
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event)).length).toBe(countsBefore)
  expect(f.instructionWrites).toHaveLength(instructionWritesBeforeAdoption)
  expect(f.adoptionWrites).toEqual({ sessions: 0, prompts: 0, instructions: 0 })
  expect(trackedHistory(f)).toEqual(oldHistory)
  expectOutboxPreserved(f, oldOutcomes)
  const completedTaskChecks = readFileSync(f.taskLog, "utf8").length
  const completedGraphChecks = readFileSync(f.graphLog, "utf8").length
  expect(completedTaskChecks).toBe(2)
  expect(completedGraphChecks).toBe(1)

  expect(f.store.plan(f.planID)).toMatchObject({ state: "accepted", artifact: candidate })
  expect(f.store.nodes(f.planID)[0]).toMatchObject({ state: "accepted", artifact: candidate })
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.store.attempts(f.planID)[0]).toMatchObject({
    id: attempt.id,
    state: "failed",
    artifact: node.artifact,
  })
  expect(f.store.adoptions(f.planID)).toHaveLength(1)
  expect(
    f.store.adoptionChecks(adoption.id).filter((check) => check.state === "completed"),
  ).toHaveLength(2)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event)).length).toBe(countsBefore)
  expect(trackedHistory(f)).toEqual(oldHistory)
  expectOutboxPreserved(f, oldOutcomes)
  const review = await integratePlan(f)
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
  expect(
    review.participants.find((participant) => participant.taskID === f.task.id)
      ?.adoptionQualification,
  ).toMatchObject({
    adoptionID: adoption.id,
    originalAttemptID: attempt.id,
    originalAttemptState: "failed",
    descendantCommit: candidate,
  })
  expect(f.instructionWrites).toHaveLength(instructionWritesBeforeAdoption)
  expect(f.adoptionWrites).toEqual({ sessions: 0, prompts: 0, instructions: 0 })
  const landed = f.store.latestTransition<{
    adoptionQualifications?: Array<{
      taskID: string
      adoptionID: string
      originalAttemptID: string
      originalAttemptState: string
      originalArtifact: string
      descendantCommit: string
      combinedArtifact: string
      taskCheckFingerprint: string
      combinedCheckFingerprint: string
    }>
  }>(f.planID, null, "INTEGRATION_RECORDED")
  expect(landed?.adoptionQualifications).toMatchObject([
    {
      taskID: f.task.id,
      adoptionID: adoption.id,
      originalAttemptID: attempt.id,
      originalAttemptState: "failed",
      originalArtifact: node.artifact,
      descendantCommit: candidate,
      combinedArtifact: candidate,
      taskCheckFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      combinedCheckFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  ])
})

test("an accepted adoption stays reviewable after switching to another registered project ID", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const currentProjectID = `current-${crypto.randomUUID()}`
  await registerProject(f.repository, {
    directory: f.root,
    opencodeProjectID: "project",
  })
  await registerProject(f.repository, {
    directory: f.root,
    opencodeProjectID: currentProjectID,
  })
  expect(sameProject("project", currentProjectID)).toBe(true)
  await f.useProjectID(currentProjectID)

  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  await f.useProjectID("project")
  const review = await integratePlan(f)

  expect(
    review.participants.find((participant) => participant.taskID === f.task.id)
      ?.adoptionQualification,
  ).toMatchObject({ adoptionID: requested.adoptionID, descendantCommit: candidate })
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
})

test("later retained requests take precedence after a clock rollback", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")

  const adoption = f.store.adoption(requested.adoptionID)!
  const retained = recordRetainedQualification(
    f,
    attempt,
    candidate,
    "accepted",
    adoption.created_at - 1,
  )
  const source = integrationTaskSources(f.store, [f.task.id], new Map()).get(f.task.id)!
  const qualified = acceptedIntegrationSource(
    f.store,
    source,
    f.task.id,
    undefined,
    f.runtime.projectID,
  )
  expect(qualified.qualification?.operationID).toBe(retained.id)
  expect(qualified.adoptionQualification).toBeUndefined()

  recordRetainedQualification(f, attempt, candidate, "failed", adoption.created_at - 2)
  expect(() =>
    acceptedIntegrationSource(f.store, source, f.task.id, undefined, f.runtime.projectID),
  ).toThrow("no current accepted retained qualification or descendant adoption")
})

test("a later accepted adoption wins a clock tie and ignores older adoption timestamps", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const command = adoptionCommand(f, attempt.id, node.artifact!, candidate)
  const earlier = (await f.runtime.command(
    { ...command, requestID: "earlier-adoption" },
    "owner",
  )) as {
    adoptionID: string
  }
  f.store.cancelAdoptions(f.planID, "Fixture: previous request stopped")
  const timestamp = Date.now()
  const retained = recordRetainedQualification(f, attempt, candidate, "accepted", timestamp)
  const requested = (await f.runtime.command(command, "owner")) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  const request = f.store.latestTransitionEntry(
    f.planID,
    f.task.id,
    "DESCENDANT_ADOPTION_REQUESTED",
  )!
  f.store.atomic((db) => {
    db.query("UPDATE runner_adoptions SET created_at=? WHERE id=?").run(
      timestamp,
      requested.adoptionID,
    )
    db.query("UPDATE runner_transitions SET created_at=? WHERE id=?").run(timestamp, request.id)
  })

  const source = integrationTaskSources(f.store, [f.task.id], new Map()).get(f.task.id)!
  const resolve = () =>
    acceptedIntegrationSource(f.store, source, f.task.id, undefined, f.runtime.projectID)
  expect(resolve().adoptionQualification?.adoptionID).toBe(requested.adoptionID)
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_adoptions SET created_at=? WHERE id=?")
      .run(timestamp + 1, earlier.adoptionID),
  )
  expect(resolve().adoptionQualification?.adoptionID).toBe(requested.adoptionID)

  // The matching operation ID under another task cannot establish order for this task.
  const event = "RETAINED_VERIFICATION_REQUESTED"
  const entry = f.store.latestTransitionEntry(f.planID, f.task.id, event)!
  f.store.atomic((db) =>
    db.query("UPDATE runner_transitions SET task_id=NULL WHERE id=?").run(entry.id),
  )
  expect(resolve).toThrow("Cannot prove current qualification request order")
  // Nor can the right task's latest request name a different operation (even if an older
  // transition has the ID we want).
  f.store.record(f.planID, f.task.id, event, { operationID: retained.id })
  f.store.record(f.planID, f.task.id, event, { operationID: crypto.randomUUID() })
  expect(resolve).toThrow("Cannot prove current qualification request order")
})

test("adoption evidence is rechecked at review staging and transactionally at landing", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")

  const adoption = f.store.adoption(requested.adoptionID)!
  const taskCheck = f.store.adoptionChecks(adoption.id, "task")[0]!
  const receipt = taskCheck.receipt!
  const failed = { ...JSON.parse(receipt), exitCode: 1 }
  const updateCheck = (
    check: Pick<typeof taskCheck, "phase" | "check_id">,
    field: "receipt" | "input_fingerprint",
    value: string,
  ) =>
    f.store.atomic((db) =>
      db
        .query(
          `UPDATE runner_adoption_checks SET ${field}=?
           WHERE adoption_id=? AND phase=? AND check_id=?`,
        )
        .run(value, adoption.id, check.phase, check.check_id),
    )
  for (const phase of ["task", "combined"] as const) {
    const check = f.store.adoptionChecks(adoption.id, phase)[0]!
    updateCheck(check, "receipt", JSON.stringify({ ...JSON.parse(check.receipt!), exitCode: 1 }))
    await expect(
      recordCompletedReview(f.store, {
        planID: f.planID,
        artifact: f.store.plan(f.planID)!.artifact!,
        targetBranch: "main",
      }),
    ).rejects.toThrow("no current accepted descendant adoption qualification")
    updateCheck(check, "receipt", check.receipt!)
  }

  const plan = f.store.plan(f.planID)!
  const review = await recordCompletedReview(f.store, {
    planID: f.planID,
    artifact: plan.artifact!,
    targetBranch: "main",
  })
  const command = {
    requestID: "land-after-adoption-source-change",
    action: "integrated" as const,
    planID: f.planID,
    artifact: plan.artifact!,
    targetBranch: "main",
    reason: "Land the reviewed adopted candidate",
  }
  updateCheck(taskCheck, "receipt", JSON.stringify(failed))
  await expect(
    prepareReviewLanding({
      host: f.runtime.host,
      store: f.store,
      plan,
      command,
      projectID: f.runtime.projectID,
      directory: f.root,
      head: candidate,
      before: undefined,
    }),
  ).rejects.toThrow("no current accepted descendant adoption qualification")
  updateCheck(taskCheck, "receipt", receipt)
  const proof = await proofForArtifact((read) => f.repository.read(read), f.root, {
    artifact: plan.artifact!,
    target: candidate,
  })
  const landing = await prepareReviewLanding({
    host: f.runtime.host,
    store: f.store,
    plan,
    command,
    projectID: f.runtime.projectID,
    directory: f.root,
    head: candidate,
    before: undefined,
  })
  expect("problem" in landing).toBe(false)
  const land = () =>
    f.store.atomic((db) =>
      recordIntegration(
        f.store,
        db,
        plan,
        command,
        "owner",
        "main",
        candidate,
        candidate,
        proof,
        undefined,
        f.runtime.projectID,
        landing,
      ),
    )
  updateCheck(taskCheck, "input_fingerprint", "stale-adoption-check-input")
  expect(land).toThrow("no current accepted descendant adoption qualification")
  updateCheck(taskCheck, "input_fingerprint", taskCheck.input_fingerprint)

  // Even a valid replacement cannot land under preflight facts for the adoption.
  recordRetainedQualification(f, attempt, candidate, "accepted", adoption.created_at - 1)
  expect(land).toThrow("Accepted task source changed while its Auditor review was being proven")
  expect(f.store.plan(f.planID)).toMatchObject({ state: "accepted", artifact: candidate })
  expect(f.store.latestTransition(f.planID, null, "INTEGRATION_RECORDED")).toBeUndefined()
  expect(new IntegrationReviewStore(f.repository).get(review.id)?.state).toBe("reported")
})

test("pre-LZ207 adoption fingerprints reuse checks through reopen and cleanup without replay", async () => {
  const f = fixture("failed-task", undefined, {
    verificationTimeoutDefaults: { inactivityTimeoutMs: 20_000, hardTimeoutMs: 40_000 },
  })
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  const taskChecks = readFileSync(f.taskLog, "utf8").length
  const combinedChecks = readFileSync(f.graphLog, "utf8").length
  expect(
    f.store.adoptionChecks(requested.adoptionID).every((check) => check.state === "completed"),
  ).toBe(true)

  const adoption = f.store.adoption(requested.adoptionID)!
  const authoredChecks = {
    task: f.task.proposal.verification,
    combined: f.planInput.verification,
  }
  for (const row of f.store.adoptionChecks(requested.adoptionID)) {
    const check = authoredChecks[row.phase as "task" | "combined"]?.find(
      (candidate) => candidate.id === row.check_id,
    )
    if (!check) throw new Error(`Missing authored ${row.phase} check ${row.check_id}`)
    // Authentic 309cfc6 identity: no separate authoredCheck property.
    const legacyFingerprint = fingerprint({
      adoptionID: adoption.id,
      adoptionInputFingerprint: adoption.input_fingerprint,
      phase: row.phase,
      check,
      workspace: row.workspace,
      artifact: row.artifact,
      environmentIdentity: row.environment_identity,
    })
    f.store.atomic((db) =>
      db
        .query(
          `UPDATE runner_adoption_checks SET check_json=?,input_fingerprint=?
           WHERE adoption_id=? AND phase=? AND check_id=?`,
        )
        .run(
          JSON.stringify(check),
          legacyFingerprint,
          requested.adoptionID,
          row.phase,
          row.check_id,
        ),
    )
  }
  const legacyRows = f.store.adoptionChecks(requested.adoptionID).map((row) => ({
    phase: row.phase,
    checkID: row.check_id,
    checkJSON: row.check_json,
    inputFingerprint: row.input_fingerprint,
    receipt: row.receipt,
    state: row.state,
  }))
  expect(legacyRows.every((row) => !JSON.parse(row.checkJSON).inactivityTimeoutMs)).toBe(true)

  // Reopen with a different project policy while the persisted checks retain
  // their original authored-only legacy shapes and timing-bound fingerprints.
  await f.reopen({ inactivityTimeoutMs: 25_000, hardTimeoutMs: 50_000 })
  await f.runtime.tick()

  expect(f.store.adoption(requested.adoptionID)?.state).toBe("accepted")
  expect(readFileSync(f.taskLog, "utf8").length).toBe(taskChecks)
  expect(readFileSync(f.graphLog, "utf8").length).toBe(combinedChecks)
  expect(
    f.store.adoptionChecks(requested.adoptionID).map((row) => ({
      phase: row.phase,
      checkID: row.check_id,
      checkJSON: row.check_json,
      inputFingerprint: row.input_fingerprint,
      receipt: row.receipt,
      state: row.state,
    })),
  ).toEqual(legacyRows)
  expect(
    f.store.adoptionChecks(requested.adoptionID).every((check) => check.state === "completed"),
  ).toBe(true)
  const taskWorkspace = f.store.adoption(requested.adoptionID)!.task_workspace!
  const combinedWorkspace = f.store.adoption(requested.adoptionID)!.combined_workspace!
  expect(readFileSync(f.taskLog, "utf8").length).toBe(taskChecks)
  expect(readFileSync(f.graphLog, "utf8").length).toBe(combinedChecks)
  await integratePlan(f)
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
  expect(f.events).toContain(`remove:${taskWorkspace}`)
  expect(f.events).toContain(`remove:${combinedWorkspace}`)
  expect(existsSync(taskWorkspace)).toBe(false)
  expect(existsSync(combinedWorkspace)).toBe(false)
  expect(
    f.store.adoptionChecks(requested.adoptionID).map((row) => ({
      phase: row.phase,
      checkID: row.check_id,
      checkJSON: row.check_json,
      inputFingerprint: row.input_fingerprint,
      receipt: row.receipt,
      state: row.state,
    })),
  ).toEqual(legacyRows)
})

test("adoption input fingerprints are versioned: new rows are v2, stored v1 rows still verify, v2 survives a commit rewrite", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  const adoption = f.store.adoption(requested.adoptionID)!
  expect(adoption.input_fingerprint.startsWith("v2:")).toBe(true)

  type Versioned = {
    currentAdoptionInputFingerprint(plan: unknown, adoption: unknown): string
    adoptionInputFingerprint(input: Record<string, unknown>, version: "v1" | "v2"): string
  }
  // The fingerprint methods live on the adoption preparation module.
  const runtime = Reflect.get(f.runtime, "adoptionPreparation") as Versioned
  const plan = f.store.plan(f.planID)!
  expect(runtime.currentAdoptionInputFingerprint(plan, adoption)).toBe(adoption.input_fingerprint)

  const input = (row: typeof adoption) => ({
    plan,
    originalPlanVersion: row.plan_version,
    taskID: row.task_id,
    taskRevision: row.task_revision,
    attemptID: row.attempt_id,
    nodeState: row.node_state,
    attemptState: row.attempt_state,
    oldArtifact: row.old_artifact,
    descendantCommit: row.descendant_commit,
    targetBranch: row.target_branch,
    landingHead: row.landing_head,
    reviewedBaseline: row.reviewed_baseline,
    candidateTree: row.candidate_tree,
    combinedArtifact: row.combined_artifact,
    reason: row.reason,
    environmentIdentity: row.environment_identity,
  })
  // A row stored before v2 carries the SHA-based hash and is recomputed as v1.
  const v1 = runtime.adoptionInputFingerprint(input(adoption), "v1")
  expect(v1.startsWith("v2:")).toBe(false)
  expect(v1).not.toBe(adoption.input_fingerprint)
  expect(
    runtime.currentAdoptionInputFingerprint(plan, { ...adoption, input_fingerprint: v1 }),
  ).toBe(v1)

  // Same tree, different commit (an amend or re-sign): v2 holds, v1 does not.
  const tree = git(f.root, ["rev-parse", `${adoption.old_artifact}^{tree}`])
  const parent = git(f.root, ["rev-parse", `${adoption.old_artifact}^`])
  const rewritten = git(f.root, ["commit-tree", tree, "-p", parent], "rewritten identity\n", {
    GIT_AUTHOR_NAME: "rewritten",
    GIT_COMMITTER_NAME: "rewritten",
  })
  expect(rewritten).not.toBe(adoption.old_artifact)
  const rewrittenRow = { ...adoption, old_artifact: rewritten }
  expect(runtime.currentAdoptionInputFingerprint(plan, rewrittenRow)).toBe(
    adoption.input_fingerprint,
  )
  expect(
    runtime.currentAdoptionInputFingerprint(plan, { ...rewrittenRow, input_fingerprint: v1 }),
  ).not.toBe(v1)
})

test("accepted task with blocked combined check adopts a descendant without rewriting acceptance or landing receipts", async () => {
  const f = fixture("blocked-combined")
  const { node, attempt } = await strand(f)
  expect(
    f.store
      .effects(f.planID)
      .some(
        (effect) =>
          effect.kind.startsWith("graph-verify:") &&
          JSON.parse(effect.receipt ?? "{}").check?.exitCode !== 0,
      ),
  ).toBe(true)
  const oldArtifact = node.artifact!
  git(f.root, ["merge", "--ff-only", oldArtifact])
  const landing = {
    requestID: "record-source-landing",
    planID: f.planID,
    action: "integrated",
    taskID: f.task.id,
    artifact: oldArtifact,
    targetBranch: "main",
    reason: "Reviewed and landed the original task result",
  }
  await recordCompletedReview(f.store, {
    planID: f.planID,
    taskID: f.task.id,
    artifact: oldArtifact,
    targetBranch: "main",
  })
  await f.runtime.command(landing, "owner")
  const before = trackedHistory(f)
  const oldOutcomes = outboxHistory(f)
  const candidate = landCandidate(f, oldArtifact)
  const eventsBefore = f.events.filter((event) => /^(create|prompt):/.test(event)).length
  const command = adoptionCommand(f, attempt.id, oldArtifact, candidate)
  const requested = (await f.runtime.command(command, "owner")) as {
    adoptionID: string
    combinedArtifact: string
  }
  expect(requested.combinedArtifact).toBe(candidate)
  await waitForAdoptionState(f, requested.adoptionID, "accepted")

  expect(f.store.adoption(requested.adoptionID)?.state).toBe("accepted")
  expect(f.store.plan(f.planID)).toMatchObject({ state: "accepted", artifact: candidate })
  expect(f.store.nodes(f.planID)[0]).toMatchObject({ state: "accepted", artifact: candidate })
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.store.attempts(f.planID)[0]).toMatchObject({
    id: attempt.id,
    state: "accepted",
    artifact: oldArtifact,
  })
  expect(trackedHistory(f)).toEqual(before)
  expectOutboxPreserved(f, oldOutcomes)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event)).length).toBe(eventsBefore)
  expect(readFileSync(f.taskLog, "utf8")).toHaveLength(2)
  expect(readFileSync(f.graphLog, "utf8")).toHaveLength(2)
  expect(f.store.adoptionChecks(requested.adoptionID, "task").map((check) => check.state)).toEqual([
    "completed",
  ])
  expect(
    f.store.adoptionChecks(requested.adoptionID, "combined").map((check) => check.state),
  ).toEqual(["completed"])
  await integratePlan(f)
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
})

test("adoption scope uses the latest reviewed integration baseline, not intervening accepted work", async () => {
  const f = fixture("blocked-combined")
  const { node, attempt } = await strand(f)
  const oldArtifact = node.artifact!
  git(f.root, ["merge", "--ff-only", oldArtifact])
  await recordCompletedReview(f.store, {
    planID: f.planID,
    taskID: f.task.id,
    artifact: oldArtifact,
    targetBranch: "main",
  })
  await f.runtime.command(
    {
      requestID: "record-source-before-intervening-work",
      planID: f.planID,
      action: "integrated",
      taskID: f.task.id,
      artifact: oldArtifact,
      targetBranch: "main",
      reason: "Reviewed the accepted task source landing",
    },
    "owner",
  )
  writeFileSync(join(f.root, "reviewed-other.txt"), "independent integrated work\n")
  git(f.root, ["add", "reviewed-other.txt"])
  git(f.root, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "commit",
    "-m",
    "independent integrated work",
  ])
  const reviewedBaseline = git(f.root, ["rev-parse", "HEAD"])
  f.store.record(f.planID, null, "INTEGRATION_RECORDED", {
    artifact: reviewedBaseline,
    branch: "main",
    head: reviewedBaseline,
    reason: "An independent accepted plan was integrated",
  })
  const candidate = landCandidate(f, oldArtifact)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, oldArtifact, candidate),
    "owner",
  )) as { adoptionID: string }
  expect(f.store.adoption(requested.adoptionID)?.reviewed_baseline).toBe(reviewedBaseline)
  expect(f.store.adoption(requested.adoptionID)).toMatchObject({
    candidate_workspace: "",
    candidate_index: "",
  })
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("accepted")
  expect(f.store.plan(f.planID)).toMatchObject({ state: "accepted", artifact: candidate })
})

test("adoption verifies reviewed main with independent work without widening worker scope", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const oldArtifact = node.artifact!
  const prompts = f.events.filter((event) => event.startsWith("prompt:"))
  const oldReceipts = trackedHistory(f).receipts
  writeFileSync(join(f.root, "parallel-ui.txt"), "independently reviewed UI work\n")
  git(f.root, ["add", "parallel-ui.txt"])
  git(f.root, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "commit",
    "-m",
    "Integrate independent work",
  ])
  git(f.root, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "merge",
    "--no-ff",
    "--no-edit",
    oldArtifact,
  ])
  const candidate = landCandidate(f, oldArtifact)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, oldArtifact, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  expect(f.store.plan(f.planID)).toMatchObject({ state: "accepted", artifact: candidate })
  expect(f.store.effectiveWriteScope(f.task.id)).toEqual(["result.txt"])
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toEqual(prompts)
  expect(trackedHistory(f).receipts).toEqual(oldReceipts)
  expect(readFileSync(join(f.root, "parallel-ui.txt"), "utf8")).toBe(
    "independently reviewed UI work\n",
  )
})

test("adoption still rejects protected-path changes in the original worker artifact", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  git(f.root, ["merge", "--ff-only", node.artifact!])
  writeFileSync(join(f.root, "unauthorized-worker.txt"), "outside worker scope\n")
  git(f.root, ["add", "unauthorized-worker.txt"])
  git(f.root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Legacy unscoped worker artifact",
  ])
  const oldArtifact = git(f.root, ["rev-parse", "HEAD"])
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET artifact=? WHERE id=?").run(oldArtifact, attempt.id)
    db.query("UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=?").run(
      oldArtifact,
      f.planID,
      f.task.id,
    )
  })
  const candidate = landCandidate(f, oldArtifact)
  await expect(
    f.runtime.command(adoptionCommand(f, attempt.id, oldArtifact, candidate), "owner"),
  ).rejects.toThrow("Worker artifact contains changes outside the task's authorized scope")
  expect(f.store.adoptions(f.planID)).toHaveLength(0)
})

test("revoking a mistaken supplemental scope restores adoption without changing the task or history", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const task = f.repository.get(f.task.id)
  const candidate = landCandidate(f, node.artifact!)
  await f.runtime.command(
    {
      requestID: "extra-scope",
      planID: f.planID,
      action: "amend-scope",
      taskID: f.task.id,
      scopeAdditions: ["parallel-ui.txt"],
      reason: "Mistaken attempt to authorize other integrated work",
    },
    "owner",
  )
  reserveActiveWriter(f, ["parallel-ui.txt"], "independent")
  await expect(
    f.runtime.command(adoptionCommand(f, attempt.id, node.artifact!, candidate), "owner"),
  ).rejects.toThrow("conflicting worker")
  const removal = {
    requestID: "remove-mistaken-scope",
    planID: f.planID,
    action: "amend-scope",
    taskID: f.task.id,
    scopeRemovals: ["parallel-ui.txt"],
    reason: "Restore the task's actual authority",
  }
  await expect(f.runtime.command(removal, "foreign-owner")).rejects.toThrow(
    "A live Architect session of this project must command the plan",
  )
  await expect(
    f.runtime.command({ ...removal, scopeRemovals: ["result.txt"] }, "owner"),
  ).rejects.toThrow("cannot remove original task scope")
  const result = await f.runtime.command(removal, "owner")
  expect(await f.runtime.command(removal, "owner")).toEqual(result)
  expect(f.store.effectiveWriteScope(f.task.id)).toEqual(["result.txt"])
  expect(f.repository.get(f.task.id)).toEqual(task)
  const history = f.store
    .activity(f.planID, f.task.id)
    .filter((entry) => entry.event === "SCOPE_AMENDED")
  expect(history).toHaveLength(2)
  expect(JSON.parse(history[0]!.payload)).toMatchObject({ additions: ["parallel-ui.txt"] })
  expect(JSON.parse(history[1]!.payload)).toMatchObject({
    removals: ["parallel-ui.txt"],
    writeScope: ["result.txt"],
  })
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("pending")
})

test("supplemental scope cannot be revoked during a writer or an active adoption", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  await f.runtime.command(
    {
      requestID: "extra-scope",
      planID: f.planID,
      action: "amend-scope",
      taskID: f.task.id,
      scopeAdditions: ["extra.txt"],
      reason: "Authorize a potential helper",
    },
    "owner",
  )
  const removal = () => ({
    requestID: "revoke-extra",
    planID: f.planID,
    action: "amend-scope",
    taskID: f.task.id,
    scopeRemovals: ["extra.txt"],
    reason: "Helper is unnecessary",
  })
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='running' WHERE id=?").run(attempt.id),
  )
  await expect(f.runtime.command(removal(), "owner")).rejects.toThrow(
    "requires stopped task writers",
  )
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='failed' WHERE id=?").run(attempt.id),
  )
  await f.runtime.command(adoptionCommand(f, attempt.id, node.artifact!, candidate), "owner")
  await expect(f.runtime.command(removal(), "owner")).rejects.toThrow(
    "A descendant adoption is pending",
  )
  expect(f.store.effectiveWriteScope(f.task.id)).toEqual(["result.txt", "extra.txt"])
})

test.each(["task", "combined"] as const)(
  "restart recovers the bound candidate at the %s check receipt cut without replaying checks",
  async (cutPhase) => {
    const f = fixture("failed-task", undefined, { manualTicks: true })
    const { node, attempt } = await strand(f)
    const candidateBinding = await isolatedCandidate(f, node.artifact!)
    const homeBefore = {
      branch: git(f.root, ["branch", "--show-current"]),
      head: git(f.root, ["rev-parse", "HEAD"]),
      files: workingFileBytes(f.root),
    }
    const complete = f.store.completeAdoptionCheck.bind(f.store)
    let cut = false
    f.store.completeAdoptionCheck = (adoptionID, phase, checkID, receipt, fence) => {
      if (!cut && phase === cutPhase) {
        cut = true
        throw new Error(`simulated ${phase} receipt database cut`)
      }
      return complete(adoptionID, phase, checkID, receipt, fence)
    }
    const requested = (await f.runtime.command(
      {
        ...adoptionCommand(f, attempt.id, node.artifact!, candidateBinding.commit),
        candidateWorkspace: candidateBinding.directory,
      },
      "owner",
    )) as { adoptionID: string }
    const persistedBinding = f.store.adoption(requested.adoptionID)!
    try {
      await waitForAdoptionCondition(
        f,
        requested.adoptionID,
        `${cutPhase} receipt cut`,
        () =>
          cut &&
          f.store.adoptionChecks(requested.adoptionID, cutPhase)[0]?.state === "intended" &&
          existsSync(f.store.adoptionChecks(requested.adoptionID, cutPhase)[0]!.receipt_path),
        true,
      )
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== `simulated ${cutPhase} receipt database cut`
      )
        throw error
    }
    expect(cut).toBe(true)
    expect(f.store.adoptionChecks(requested.adoptionID, cutPhase)[0]?.state).toBe("intended")
    const checkCountsBeforeRestart = {
      task: existsSync(f.taskLog) ? readFileSync(f.taskLog, "utf8").length : 0,
      combined: existsSync(f.graphLog) ? readFileSync(f.graphLog, "utf8").length : 0,
    }
    const checkRow = f.store.adoptionChecks(requested.adoptionID, cutPhase)[0]!
    expect(existsSync(checkRow.receipt_path)).toBe(true)
    const attemptsBeforeRestart = f.store.attempts(f.planID).length
    const admissionsBeforeRestart = f.events.filter((event) =>
      /^(create|prompt):/.test(event),
    ).length

    await f.reopen()
    await waitForAdoptionState(f, requested.adoptionID, "accepted")

    expect(f.store.adoption(requested.adoptionID)).toMatchObject({
      state: "accepted",
      candidate_workspace: realpathSync(candidateBinding.directory),
      descendant_commit: candidateBinding.commit,
      target_branch: "main",
      candidate_tree: git(candidateBinding.directory, ["rev-parse", "HEAD^{tree}"]),
      candidate_index: git(candidateBinding.directory, ["write-tree"]),
      input_fingerprint: persistedBinding.input_fingerprint,
    })
    expect(await f.host.worktrees()).toContain(realpathSync(candidateBinding.directory))
    expect({
      branch: git(f.root, ["branch", "--show-current"]),
      head: git(f.root, ["rev-parse", "HEAD"]),
      files: workingFileBytes(f.root),
    }).toEqual(homeBefore)
    expect(
      f.store.adoptionChecks(requested.adoptionID).every((check) => check.state === "completed"),
    ).toBe(true)
    expect(existsSync(f.taskLog) ? readFileSync(f.taskLog, "utf8").length : 0).toBe(
      checkCountsBeforeRestart.task,
    )
    expect(existsSync(f.graphLog) ? readFileSync(f.graphLog, "utf8").length : 0).toBe(
      checkCountsBeforeRestart.combined + (cutPhase === "task" ? 1 : 0),
    )
    expect(f.store.attempts(f.planID)).toHaveLength(attemptsBeforeRestart)
    expect(f.events.filter((event) => /^(create|prompt):/.test(event)).length).toBe(
      admissionsBeforeRestart,
    )
  },
  15_000,
)

test("only active worker reservations with conflicting write scopes block adoption", async () => {
  for (const [label, scope, blocked] of [
    ["unrelated", ["unrelated/**"], false],
    ["conflicting", ["result.txt"], true],
  ] as const) {
    const f = fixture("failed-task")
    const { node, attempt } = await strand(f)
    const candidate = landCandidate(f, node.artifact!)
    reserveActiveWriter(f, [...scope], label)
    const command = adoptionCommand(f, attempt.id, node.artifact!, candidate)
    if (blocked)
      await expect(f.runtime.command(command, "owner")).rejects.toThrow("conflicting worker")
    else {
      const requested = (await f.runtime.command(command, "owner")) as { adoptionID: string }
      expect(f.store.adoption(requested.adoptionID)?.state).toBe("pending")
    }
  }
})

test("irrelevant environment churn is ignored while check inputs and operation evidence stay isolated", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const firstCommand = adoptionCommand(f, attempt.id, node.artifact!, candidate)
  const first = (await f.runtime.command(firstCommand, "owner")) as { adoptionID: string }

  const currentEnvironment = verificationEnvironmentIdentity()
  const oldValue = process.env.LAZERS_ADOPTION_TEST_ENV
  const oldLanguage = process.env.LANG
  try {
    process.env.LAZERS_ADOPTION_TEST_ENV = "credential-value-must-not-enter-evidence"
    expect(verificationEnvironmentIdentity()).toBe(currentEnvironment)
    process.env.LANG = `${oldLanguage ?? ""}.lazers-changed-input`
    expect(verificationEnvironmentIdentity()).not.toBe(currentEnvironment)
    await f.runtime.tick()
  } finally {
    if (oldValue === undefined) delete process.env.LAZERS_ADOPTION_TEST_ENV
    else process.env.LAZERS_ADOPTION_TEST_ENV = oldValue
    if (oldLanguage === undefined) delete process.env.LANG
    else process.env.LANG = oldLanguage
  }
  await waitForAdoptionState(f, first.adoptionID, "accepted")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("accepted")
  expect(
    f.store.adoptionChecks(first.adoptionID).every((check) => check.state === "completed"),
  ).toBe(true)
  expect(f.store.attempts(f.planID)).toHaveLength(1)
})

test("changed verification command input invalidates completed adoption receipts", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  writeFileSync(f.graphGate, "wait\n")
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionCondition(f, requested.adoptionID, "combined verification barrier", () =>
    existsSync(f.graphStarted),
  )
  const taskRow = f.store.atomic((db) =>
    db.query<{ body: string }, [string]>("SELECT body FROM tasks WHERE id=?").get(f.task.id)!,
  )
  const changedTask = JSON.parse(taskRow.body)
  changedTask.proposal.verification[0].command = "true"
  f.store.atomic((db) =>
    db.query("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(changedTask), f.task.id),
  )
  writeFileSync(f.graphRelease, "go\n")
  await waitForAdoptionState(f, requested.adoptionID, "held")
  expect(f.store.plan(f.planID)?.state).toBe("blocked")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.adoptionChecks(requested.adoptionID, "task")[0]?.state).toBe("completed")
  expect(readFileSync(f.taskLog, "utf8")).toHaveLength(2)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toHaveLength(2)
})

test("owner-session loss after verification is replaced by a fresh Architect and acceptance still publishes", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  writeFileSync(f.graphGate, "wait\n")
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionCondition(f, requested.adoptionID, "combined verification barrier", () =>
    existsSync(f.graphStarted),
  )
  f.store.atomic((db) =>
    db.query("UPDATE runner_outbox SET state='consumed' WHERE plan_id=?").run(f.planID),
  )
  f.sessions.get("owner")!.archived = true
  f.host.createArchitect = async (input) => {
    f.sessions.set(input.id, {
      ...structuredClone(f.sessions.get("owner")!),
      id: input.id,
      archived: false,
      metadata: {
        lazersContinuation: true,
        lazersPlanID: input.planID,
        ...(input.planIDs ? { lazersPlanIDs: input.planIDs } : {}),
        lazersSourceSessionID: input.sourceSessionID,
      },
    })
  }
  writeFileSync(f.graphRelease, "go\n")
  await f.runtime.tick()
  // Depends on the adoption fix: owner replacement must not bump the plan version.
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  expect(f.store.plan(f.planID)?.owner).not.toBe("owner")
  expect(f.sessions.get(f.store.plan(f.planID)!.owner)?.agent).toBe("architect")
})

test("candidate index changes during combined verification invalidate publication", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  writeFileSync(f.graphGate, "wait\n")
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionCondition(f, requested.adoptionID, "combined verification barrier", () =>
    existsSync(f.graphStarted),
  )
  const combinedActivity = verificationActivitiesForDatabase(f.repository.path).find(
    (activity) =>
      activity.metadata.adoptionID === requested.adoptionID &&
      activity.metadata.phase === "combined",
  )
  expect(combinedActivity?.state).toBe("running")
  writeFileSync(join(f.root, "staged-during-verification.txt"), "new input\n")
  git(f.root, ["add", "staged-during-verification.txt"])
  writeFileSync(f.graphRelease, "go\n")
  await waitForAdoptionState(f, requested.adoptionID, "held")
  await combinedActivity!.settled
  expect(f.store.plan(f.planID)?.state).toBe("blocked")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.adoptionChecks(requested.adoptionID, "task")[0]?.state).toBe("completed")
  const combinedCheck = f.store.adoptionChecks(requested.adoptionID, "combined")[0]!
  expect(combinedCheck.state).toBe("intended")
  expect(existsSync(combinedCheck.receipt_path)).toBe(true)
  expect(JSON.parse(readFileSync(combinedCheck.receipt_path, "utf8"))).toMatchObject({
    id: "combined-check",
    cwd: combinedCheck.workspace,
    artifact: candidate,
    inputIdentity: candidate,
    exitCode: 0,
  })
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toHaveLength(2)
  expect(f.events.some((event) => event.startsWith("remove:"))).toBe(false)
})

test("dirty candidates, wrong bindings, foreign owners, and worker controls fail closed", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const good = adoptionCommand(f, attempt.id, node.artifact!, candidate)
  await expect(
    f.runtime.command({ ...good, attemptID: crypto.randomUUID() }, "owner"),
  ).rejects.toThrow("exact latest task attempt")
  await expect(f.runtime.command({ ...good, artifact: f.base }, "owner")).rejects.toThrow(
    "exact latest attempt and task result",
  )
  await expect(f.runtime.command(good, "foreign-owner")).rejects.toThrow(
    "A live Architect session of this project must command the plan",
  )
  const worker = f.sessions.get(attempt.session_id)!
  const workerMetadata = worker.metadata
  worker.metadata = { ...worker.metadata, lazersAttemptID: "replaced-attempt" }
  await expect(
    f.runtime.command({ ...good, requestID: "replaced-worker-session" }, "owner"),
  ).rejects.toThrow("Latest worker session is not the owned attempt")
  worker.metadata = workerMetadata
  worker.pendingPermissions = 1
  await expect(
    f.runtime.command({ ...good, requestID: "pending-control" }, "owner"),
  ).rejects.toThrow("control state is not conclusively idle")
  worker.pendingPermissions = 0
  worker.busy = true
  await expect(f.runtime.command({ ...good, requestID: "active-worker" }, "owner")).rejects.toThrow(
    "control state is not conclusively idle",
  )
  worker.busy = false
  writeFileSync(join(f.root, "unrelated.txt"), "dirty\n")
  await expect(
    f.runtime.command({ ...good, requestID: "dirty-candidate" }, "owner"),
  ).rejects.toThrow("Dirty or unmerged candidate checkout")
  rmSync(join(f.root, "unrelated.txt"))
  git(f.root, ["branch", "conflict-candidate", f.base])
  git(f.root, ["switch", "conflict-candidate"])
  writeFileSync(join(f.root, "result.txt"), "conflict\n")
  git(f.root, ["add", "result.txt"])
  git(f.root, [
    "-c",
    "user.name=reviewer",
    "-c",
    "user.email=reviewer@example.invalid",
    "commit",
    "-m",
    "conflicting candidate",
  ])
  git(f.root, ["switch", "main"])
  const merge = Bun.spawnSync(["git", "merge", "conflict-candidate"], { cwd: f.root })
  expect(merge.exitCode).not.toBe(0)
  await expect(
    f.runtime.command(
      { ...good, requestID: "unmerged-candidate", descendantCommit: candidate },
      "owner",
    ),
  ).rejects.toThrow("Dirty or unmerged candidate checkout")
  git(f.root, ["merge", "--abort"])
  const uncertainCheck = f.store
    .effects(f.planID)
    .find((effect) => effect.kind === "verify:task-check")!
  f.store.atomic((db) =>
    db.query("UPDATE runner_effects SET state='uncertain' WHERE id=?").run(uncertainCheck.id),
  )
  await expect(
    f.runtime.command({ ...good, requestID: "uncertain-old-check" }, "owner"),
  ).rejects.toThrow("Uncertain effects must be resolved")
  expect(f.store.adoptions(f.planID)).toHaveLength(0)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toHaveLength(2)
})

test("active adoption scopes are reserved transactionally across plans", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const current = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  expect(f.store.activeAdoptions()).toHaveLength(1)

  const taskID = crypto.randomUUID()
  f.repository.insert({
    ...structuredClone(f.task),
    id: taskID,
    createdAt: new Date().toISOString(),
    proposal: { ...structuredClone(f.task.proposal), objective: "A competing task" },
  })
  const submitted = f.store.submit(
    {
      ...f.planInput,
      requestID: "competing-plan",
      nodes: [{ taskID, revision: 1 as const }],
      integrationOrder: [taskID],
    },
    "owner",
  ) as { planID: string }
  f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET state='blocked' WHERE id=?").run(submitted.planID),
  )
  const competingPlan = f.store.plan(submitted.planID)!
  await expect(
    Promise.resolve().then(() =>
      f.store.createAdoption({
        id: crypto.randomUUID(),
        planID: competingPlan.id,
        taskID,
        writeScope: f.store.effectiveWriteScope(taskID),
        requestID: "competing-adoption",
        owner: "owner",
        expectedVersion: competingPlan.version,
        taskRevision: 1,
        attemptID: crypto.randomUUID(),
        nodeState: "failed",
        attemptState: "failed",
        oldArtifact: node.artifact!,
        descendantCommit: candidate,
        targetBranch: "main",
        landingHead: candidate,
        reviewedBaseline: node.artifact!,
        candidateTree: git(f.root, ["rev-parse", `${candidate}^{tree}`]),
        inputFingerprint: "competing-input",
        environmentIdentity: "competing-environment",
        reason: "This operation must not steal a live reservation",
        combinedArtifact: candidate,
      }),
    ),
  ).rejects.toThrow("active descendant reservation conflicts")
  expect(f.store.activeAdoptions().map((item) => item.id)).toEqual([current.adoptionID])
  expect(f.store.adoptions(submitted.planID)).toHaveLength(0)
  expect(f.store.plan(submitted.planID)?.version).toBe(competingPlan.version)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event))).toHaveLength(2)
})

test("a worker activated after the final idle observation still fences adoption publication", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  writeFileSync(f.graphGate, "wait\n")
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionCondition(f, requested.adoptionID, "combined verification barrier", () =>
    existsSync(f.graphStarted),
  )
  let activatedDuringFinalRead = false
  f.setWorkerSessionHook(4, () => {
    activatedDuringFinalRead = true
    f.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET state='running' WHERE id=?").run(attempt.id),
    )
  })
  writeFileSync(f.graphRelease, "go\n")
  await waitForAdoptionState(f, requested.adoptionID, "held")
  expect(activatedDuringFinalRead).toBe(true)
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET state='failed' WHERE id=?").run(attempt.id),
  )
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("held")
  expect(f.store.plan(f.planID)?.state).toBe("blocked")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.store.attempts(f.planID)[0]).toMatchObject({ id: attempt.id, state: "failed" })
})

test("cancellation during a fresh check fences acceptance and cleans the settled adoption workspace", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = await isolatedCandidate(f, node.artifact!)
  const command = {
    ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
    candidateWorkspace: candidate.directory,
  }
  const requested = (await f.runtime.command(command, "owner")) as { adoptionID: string }
  const adoption = f.store.adoption(requested.adoptionID)!
  writeFileSync(f.taskGate, "wait\n")
  const tick = f.runtime.tick()
  for (let i = 0; i < 500 && !existsSync(f.taskStarted); i++) await Bun.sleep(10)
  expect(existsSync(f.taskStarted)).toBe(true)
  await f.runtime.command(
    {
      requestID: "cancel-adoption",
      planID: f.planID,
      action: "cancel",
    },
    "owner",
  )
  writeFileSync(f.taskRelease, "go\n")
  await tick
  await waitForAdoptionState(f, adoption.id, "cancelled")
  expect(f.store.adoption(adoption.id)?.state).toBe("cancelled")
  expect(f.store.plan(f.planID)?.state).toBe("cancelled")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(
    f.store
      .effects(f.planID)
      .some((effect) => effect.kind.startsWith("adoption-") && effect.state === "completed"),
  ).toBe(true)
  const taskWorkspace = f.store
    .effects(f.planID)
    .find((effect) => effect.kind === "adoption-task-worktree")!
  const taskWorkspacePath = JSON.parse(taskWorkspace.receipt!).workspace as string
  await waitForAdoptionCondition(
    f,
    adoption.id,
    "cancelled task-check workspace cleanup",
    () => f.events.includes(`remove:${taskWorkspacePath}`),
    true,
  )
  expect(f.events).toContain(`remove:${taskWorkspacePath}`)
  expect(await f.host.worktrees()).toContain(realpathSync(candidate.directory))
  expect(git(candidate.directory, ["rev-parse", "HEAD"])).toBe(candidate.commit)
})

test("cancellation during combined checks prevents acceptance and cleans settled adoption workspaces", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = await isolatedCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    {
      ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
      candidateWorkspace: candidate.directory,
    },
    "owner",
  )) as { adoptionID: string }
  writeFileSync(f.graphGate, "wait\n")
  const tick = f.runtime.tick()
  for (let i = 0; i < 500 && !existsSync(f.graphStarted); i++) await Bun.sleep(10)
  expect(existsSync(f.graphStarted)).toBe(true)
  await f.runtime.command(
    {
      requestID: "cancel-during-combined-check",
      planID: f.planID,
      action: "cancel",
    },
    "owner",
  )
  writeFileSync(f.graphRelease, "go\n")
  await tick
  await waitForAdoptionState(f, requested.adoptionID, "cancelled")
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("cancelled")
  expect(f.store.plan(f.planID)?.state).toBe("cancelled")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.store.adoptionChecks(requested.adoptionID, "task")[0]?.state).toBe("completed")
  expect(f.store.adoptionChecks(requested.adoptionID, "combined")[0]?.state).toBe("completed")
  const adoptionWorkspaces = f.store
    .effects(f.planID)
    .filter((effect) => effect.kind.startsWith("adoption-") && effect.kind.endsWith("worktree"))
    .map((effect) => JSON.parse(effect.receipt!).workspace as string)
  expect(adoptionWorkspaces.length).toBeGreaterThan(0)
  await waitForAdoptionCondition(
    f,
    requested.adoptionID,
    "cancelled combined-check workspace cleanup",
    () => adoptionWorkspaces.every((workspace) => f.events.includes(`remove:${workspace}`)),
    true,
  )
  expect(adoptionWorkspaces.every((workspace) => f.events.includes(`remove:${workspace}`))).toBe(
    true,
  )
  expect(await f.host.worktrees()).toContain(realpathSync(candidate.directory))
  expect(git(candidate.directory, ["rev-parse", "HEAD"])).toBe(candidate.commit)
})

test("timed-out adoption checks hold without repair, new worker turns, or acceptance", async () => {
  const f = fixture("failed-task", undefined, {
    taskTiming: { inactivityTimeoutMs: 1_000, hardTimeoutMs: 5_000 },
  })
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  const before = f.events.filter((event) => /^(create|prompt):/.test(event)).length
  writeFileSync(f.taskTimeoutGate, "timeout\n")
  await waitForAdoptionState(f, requested.adoptionID, "held")
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("held")
  expect(f.store.plan(f.planID)?.state).toBe("blocked")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(f.events.filter((event) => /^(create|prompt):/.test(event)).length).toBe(before)
  const receipt = JSON.parse(f.store.adoptionChecks(requested.adoptionID, "task")[0]!.receipt!)
  expect(receipt.timedOut).toBe(true)
  expect(receipt.exitCode).not.toBe(0)
  expect(receipt).not.toHaveProperty("unchanged")
  expect(f.store.adoptionChecks(requested.adoptionID, "combined")).toHaveLength(0)
})

test("cancel during worker observation does not create a candidate worktree or publish acceptance", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  const before = f.events.filter((event) => event.startsWith("worktree:")).length
  const releaseObservation = f.setObservationGate()
  const tick = f.runtime.tick()
  await Bun.sleep(20)
  await f.runtime.command(
    {
      requestID: "cancel-during-observation",
      planID: f.planID,
      action: "cancel",
    },
    "owner",
  )
  releaseObservation(f.sessions.get(attempt.session_id)!)
  await tick
  await waitForAdoptionState(f, requested.adoptionID, "cancelled")
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("cancelled")
  expect(f.store.plan(f.planID)?.state).toBe("cancelled")
  expect(f.events.filter((event) => event.startsWith("worktree:")).length).toBe(before)
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
})

test("successful mutating checks retain their result and require authorized candidate repair", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  writeFileSync(f.mutationGate, "mutate\n")
  await waitForAdoptionState(f, requested.adoptionID, "held")
  expect(f.store.plan(f.planID)?.state).toBe("blocked")
  expect(f.store.nodes(f.planID)[0]?.state).toBe("failed")
  expect(f.store.attempts(f.planID)).toHaveLength(1)
  expect(
    f.store
      .effects(f.planID)
      .some((effect) => effect.kind.startsWith("adoption-") && effect.state === "uncertain"),
  ).toBe(false)
  expect(f.store.adoptionChecks(requested.adoptionID, "task")[0]?.state).toBe("completed")
  expect(
    JSON.parse(f.store.adoptionChecks(requested.adoptionID, "task")[0]!.receipt!),
  ).toMatchObject({
    exitCode: 0,
    timedOut: false,
  })
  expect(f.store.plan(f.planID)?.reason).toContain("authorize retained repair")
  expect(
    JSON.parse(f.store.adoptionChecks(requested.adoptionID, "task")[0]!.receipt!).unchanged,
  ).toBeUndefined()
})

test("an adoption check whose run never reported is run again and the adoption is accepted", async () => {
  const f = fixture("failed-task")
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const activities = Reflect.get(f.runtime, "checkActivities") as {
    startCheckActivity: (input: { metadata?: Record<string, unknown> }) => unknown
  }
  const start = activities.startCheckActivity.bind(activities)
  let lost = 0
  activities.startCheckActivity = (input) => {
    // The first task-phase check run dies with the service before it reports.
    if (input.metadata?.kind === "adoption" && input.metadata.phase === "task" && !lost++)
      return undefined
    return start(input as never)
  }
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  expect(lost).toBeGreaterThan(1)
  expect(f.store.plan(f.planID)?.reason ?? "").not.toContain("not replayed")
  expect(
    f.store.adoptionChecks(requested.adoptionID).every((check) => check.state === "completed"),
  ).toBe(true)
})

test("a cancelled sibling without an artifact does not block descendant adoption", async () => {
  const f = fixture("failed-task", undefined, { cancelledSibling: true })
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const requested = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, requested.adoptionID, "accepted")
  expect(f.store.adoption(requested.adoptionID)?.state).toBe("accepted")
  expect(f.store.nodes(f.planID).map((n) => n.state)).toEqual(["accepted", "cancelled"])
  expect(f.store.attempts(f.planID)).toHaveLength(1)
})

test("identical adoption checks reuse the task execution and its prepared worktree", async () => {
  const command = 'test "$(cat result.txt)" = good'
  const f = fixture("failed-task", undefined, { taskCommand: command, combinedCommand: command })
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const result = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, result.adoptionID, "accepted")
  const adoption = f.store.adoption(result.adoptionID)!
  expect(adoption.combined_workspace).toBe(adoption.task_workspace)
  const [taskCheck] = f.store.adoptionChecks(adoption.id, "task")
  const [combinedCheck] = f.store.adoptionChecks(adoption.id, "combined")
  expect(JSON.parse(combinedCheck!.receipt!)).toMatchObject({
    id: "combined-check",
    reusedFrom: { phase: "task", checkID: "task-check" },
    startedAt: JSON.parse(taskCheck!.receipt!).startedAt,
  })
  expect(existsSync(combinedCheck!.receipt_path)).toBe(false)
  await integratePlan(f)
  expect(f.store.plan(f.planID)?.state).toBe("integrated")
})

test("conclusive adoption setup failure notifies Architect once and stops retrying", async () => {
  let installs = 0
  const f = fixture("failed-task", undefined, {
    retainedDependencyInstaller: async () => {
      installs++
      throw new Error("installer cannot resolve configured package")
    },
  })
  const { node, attempt } = await strand(f)
  const candidate = landCandidate(f, node.artifact!)
  const project = await registerProject(f.store.repository, {
    directory: f.root,
    opencodeProjectID: "project",
  })
  const parsed = parseProfile({
    toolchains: ["bun"],
    install: "bun install",
    verify: [{ id: "task-check", command: "test -s result.txt" }],
    source: { include: ["**"] },
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  activateRevision(f.store.repository, {
    projectKey: project.key,
    profile: parsed.profile,
    author: { kind: "architect", sessionID: "owner", agent: "architect" },
    reason: "Configure adoption installer",
    proofs: [
      {
        key: "install:0",
        command: "bun install",
        outcome: "proven",
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        ranAt: Date.now(),
      },
    ],
  })
  const result = (await f.runtime.command(
    adoptionCommand(f, attempt.id, node.artifact!, candidate),
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionState(f, result.adoptionID, "held")
  await drive(f.runtime)
  expect(installs).toBe(1)
  expect(f.store.adoption(result.adoptionID)?.hold_reason).toContain(
    "installer cannot resolve configured package",
  )
  expect(JSON.stringify(outboxHistory(f))).toContain(
    "Fix the setup cause and retry adopt-descendant",
  )
  expect(f.store.adoptionChecks(result.adoptionID)).toHaveLength(0)
})
