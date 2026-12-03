import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodeReviewIntegrationStore } from "../../code-review/integrations/store.ts"
import { git } from "../artifacts.ts"
import {
  acceptIntegrationReview,
  cleanup,
  drive,
  fixture,
  runPlan,
  registeredPlanCommand,
  registeredIntegrationReview,
  TaskRuntime,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { retainedVerification } from "../retained-verification/store.ts"
import { CodeReviewResolver } from "../../code-review/comparisons/resolver.ts"
import { IntegrationReviewStore } from "../integration-review/store.ts"
import { prepareManagedTargetIntegration } from "./target.ts"
import { proofForArtifact } from "../integration-proof.ts"
import { prepareReviewLanding } from "../integration-review/gate.ts"
import { recordIntegration } from "./record.ts"

useRuntimeFixtureCleanup()

async function qualifiedFixture(sameArtifact = false) {
  const state = mkdtempSync(join(tmpdir(), "lazers-integration-state-"))
  const f = fixture({
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
    checkCommand: sameArtifact
      ? `test -f '${join(state, "ready")}'`
      : 'test "$(cat a.txt)" = "repaired"',
    combinedCheckCommand: sameArtifact ? "true" : 'test "$(cat a.txt)" = "repaired"',
  })
  const planID = f.receipt.planID
  // Production plugin data is outside the checkout; the general runner fixture nests it.
  f.runtime = new (class extends TaskRuntime {
    override get dataDirectory() {
      return state
    }
  })(f.store, f.host, "project")
  cleanup.push(() => {
    rmSync(state, { recursive: true, force: true })
  })
  const registered = await registeredPlanCommand(f.runtime)
  const execute = async (input: unknown) => {
    const result = await registered.execute(input)
    if (typeof result.content !== "string") throw new Error("Expected command JSON")
    return JSON.parse(result.content) as { operationID: string; integrationIDs: string[] }
  }
  await runPlan(f)
  await drive(f.runtime, 3)
  const started = f.store.attempts(planID)[0]!
  f.completeWorker(started.session_id)
  await drive(f.runtime, 6)
  const attempt = f.store.attempt(started.id)!
  expect(attempt.state).toBe("failed")
  await f.runtime.command(
    { requestID: "pause", action: "pause", planID, reason: "Qualify reviewed descendant" },
    "owner",
  )
  let artifact = attempt.artifact!
  if (sameArtifact) {
    // A transient check failure can be rechecked without changing the committed candidate.
    writeFileSync(join(state, "ready"), "ready")
  } else {
    f.store.atomic((db) => {
      f.store.move(planID, attempt.task_id, "RETRY")
      db.query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running'),reason=NULL WHERE id=?",
      ).run(planID)
    })
    const external = await f.host.worktree({
      directory: `${f.root}.worktrees/external`,
      base: attempt.artifact!,
    })
    writeFileSync(join(external, "a.txt"), "repaired")
    git(external, ["add", "a.txt"])
    git(external, ["commit", "-m", "fix: external repair"])
    artifact = git(external, ["rev-parse", "HEAD"])
  }
  const qualified = await execute({
    requestID: "qualify",
    action: "verify-retained",
    projectID: f.runtime.projectID,
    planID,
    planRevision: f.store.plan(planID)!.revision,
    taskID: attempt.task_id,
    taskRevision: f.tasks[0]!.revision,
    attemptID: attempt.id,
    artifact,
    ...(!sameArtifact ? { externalPredecessor: attempt.artifact! } : {}),
    reason: "Qualify the reviewed descendant without relabelling the failed attempt",
  })
  for (let i = 0; i < 80 && f.store.plan(planID)?.state !== "accepted"; i++) {
    await drive(f.runtime, 1)
    await Bun.sleep(10)
  }
  expect(f.store.atomic((db) => retainedVerification(db, qualified.operationID))).toMatchObject({
    state: "accepted",
    cleanupState: "complete",
  })
  expect(f.store.plan(planID)?.state).toBe("accepted")
  expect(f.store.attempt(attempt.id)).toEqual(attempt)
  await f.runtime.command(
    {
      requestID: "target",
      action: "integration-target",
      planID,
      targetBranch: "main",
      expectedTargetHead: f.base,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [attempt.task_id],
      reason: "Bind the reviewed target",
    },
    "owner",
  )
  const command = {
    requestID: "land",
    action: "integrated" as const,
    planID,
    taskID: attempt.task_id,
    artifact,
    targetBranch: "main",
    expectedTargetHead: artifact,
    reason: "The complete Auditor review and qualified candidate are merged",
  }
  return { ...f, planID, attempt, artifact, operationID: qualified.operationID, command, execute }
}

test("qualified external candidate lands through managed review without rewriting its failed attempt", async () => {
  const f = await qualifiedFixture()
  const review = await acceptIntegrationReview(f, {
    planID: f.planID,
    taskID: f.attempt.task_id,
    candidate: f.artifact,
  })
  expect(review.participants).toEqual([
    { taskID: f.attempt.task_id, artifact: f.artifact, attemptID: null, baseCommit: null },
  ])
  git(f.root, ["merge", "--ff-only", f.artifact])
  const receipt = await f.execute(f.command)
  expect(await f.execute(f.command)).toEqual(receipt)
  const integrations = new CodeReviewIntegrationStore(f.repository)
  const integration = integrations.integration(f.attempt.task_id, receipt.integrationIDs[0]!)!
  expect(integration).toMatchObject({
    attemptID: null,
    sourceArtifactRevision: f.artifact,
    sourceWorkspaceID: f.attempt.workspace,
    lineage: "proven",
    retainedQualification: {
      operationID: f.operationID,
      originalAttemptID: f.attempt.id,
      originalArtifact: f.attempt.artifact,
      originalSessionID: f.attempt.session_id,
      originalMessageID: f.attempt.message_id,
      originalWorkspace: f.attempt.workspace,
    },
  })
  expect(f.store.attempt(f.attempt.id)).toEqual(f.attempt)
  expect(new IntegrationReviewStore(f.repository).get(review.id)?.state).toBe("landed")
  const resolver = new CodeReviewResolver(f.repository, f.store, f.runtime.projectID)
  const comparison = resolver.store.comparison(integrations.comparisonID(integration.id)!)!
  expect(comparison.identity.attemptID).toBeNull()
  const source = resolver.sourceIdentity(comparison, "head", "a.txt")
  // The external author's workspace and verification resources are no longer needed to inspect.
  const operation = f.store.atomic((db) => retainedVerification(db, f.operationID))!
  expect(existsSync(operation.taskWorkspace!)).toBe(false)
  git(f.root, ["reflog", "expire", "--expire=now", "--all"])
  git(f.root, ["gc", "--prune=now"])
  expect(
    (
      await resolver.sourceWindow(
        { sessionID: "owner", source, startLine: 1, endLine: 1 },
        new AbortController().signal,
      )
    ).text,
  ).toBe("repaired")
  expect(f.store.atomic((db) => retainedVerification(db, f.operationID))).toEqual(operation)
  expect(existsSync(f.attempt.workspace)).toBe(true)
  const original = await resolver.resolve(
    {
      sessionID: "owner",
      taskID: f.attempt.task_id,
      mode: "attempt",
      attemptID: f.attempt.id,
    },
    new AbortController().signal,
  )
  const originalSource = resolver.sourceIdentity(original, "head", "a.txt")
  expect(
    (
      await resolver.sourceWindow(
        {
          sessionID: "owner",
          source: originalSource,
          startLine: 1,
          endLine: 1,
        },
        new AbortController().signal,
      )
    ).text,
  ).toBe("a")
})

test("qualification of the original failed artifact preserves its existing review attempt identity", async () => {
  const f = await qualifiedFixture(true)
  const review = await acceptIntegrationReview(f, {
    planID: f.planID,
    taskID: f.attempt.task_id,
    candidate: f.artifact,
  })
  expect(review.participants[0]?.attemptID).toBe(f.attempt.id)
  git(f.root, ["merge", "--ff-only", f.artifact])
  const receipt = await f.execute(f.command)
  expect(
    new CodeReviewIntegrationStore(f.repository).integration(
      f.attempt.task_id,
      receipt.integrationIDs[0]!,
    ),
  ).toMatchObject({
    attemptID: f.attempt.id,
    retainedQualification: { operationID: f.operationID },
  })
  expect(f.store.attempt(f.attempt.id)).toEqual(f.attempt)
})

test("retained landing still requires the exact complete Auditor review and merged final", async () => {
  const f = await qualifiedFixture()
  git(f.root, ["merge", "--ff-only", f.artifact])
  await expect(f.execute(f.command)).rejects.toThrow("No complete Auditor review")
  // A review of the combined plan is not a task review, despite the same candidate.
  await acceptIntegrationReview(f, { planID: f.planID })
  await expect(f.execute(f.command)).rejects.toThrow("No complete Auditor review")
  // The Auditor's actual final commit must land, not just the accepted candidate.
  const tree = git(f.root, ["rev-parse", `${f.artifact}^{tree}`])
  const final = git(f.root, ["commit-tree", tree, "-p", f.artifact, "-m", "review: final"])
  await acceptIntegrationReview(f, {
    planID: f.planID,
    taskID: f.attempt.task_id,
    candidate: final,
  })
  await expect(f.execute(f.command)).rejects.toThrow("merge it first")
  git(f.root, ["merge", "--ff-only", final])
  expect(await f.execute({ ...f.command, expectedTargetHead: final })).toHaveProperty(
    "integrationIDs",
  )
})

test("plan-scoped landing accepts the qualified null participant without relabelling the worker", async () => {
  const f = await qualifiedFixture()
  git(f.root, ["merge", "--ff-only", f.artifact])
  const review = await acceptIntegrationReview(f, { planID: f.planID })
  expect(review.participants[0]?.attemptID).toBeNull()
  const command = {
    requestID: "land-plan",
    action: "integrated" as const,
    planID: f.planID,
    artifact: f.store.plan(f.planID)!.artifact!,
    targetBranch: "main",
    expectedTargetHead: f.artifact,
    reason: "Land the complete reviewed plan, leaving cleanup to its own authority",
  }
  const plan = f.store.plan(f.planID)!
  const proof = await proofForArtifact((read) => f.repository.read(read), f.root, {
    artifact: command.artifact,
    target: f.artifact,
  })
  const landing = await prepareReviewLanding({
    host: f.runtime.host,
    store: f.store,
    plan,
    command,
    projectID: f.runtime.projectID,
    directory: f.root,
    head: f.artifact,
    before: undefined,
  })
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET base_commit=? WHERE id=?").run(f.artifact, f.attempt.id),
  )
  expect(() =>
    f.store.atomic((db) =>
      recordIntegration(
        f.store,
        db,
        plan,
        command,
        "owner",
        "main",
        f.artifact,
        f.artifact,
        proof,
        undefined,
        f.runtime.projectID,
        landing,
      ),
    ),
  ).toThrow("source changed")
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_attempts SET base_commit=? WHERE id=?")
      .run(f.attempt.base_commit, f.attempt.id),
  )
  expect(await f.execute(command)).toMatchObject({ status: "cleanup-requested" })
  expect(new IntegrationReviewStore(f.repository).get(review.id)?.state).toBe("landed")
  expect(f.store.attempt(f.attempt.id)).toEqual(f.attempt)
  expect(existsSync(f.attempt.workspace)).toBe(true)
})

test("a shared batch preserves both qualified and ordinary attempt source identities", async () => {
  const f = await qualifiedFixture()
  const second = f.createTask("repaired", "a.txt")
  const secondPlan = f.store.submit(f.inputFor([second], { requestID: "second-plan" }), "owner")
  await runPlan(f, secondPlan.planID, "run-second")
  await drive(f.runtime, 3)
  const ordinary = f.store.attempts(secondPlan.planID)[0]!
  f.completeWorker(ordinary.session_id)
  await drive(f.runtime, 6)
  expect(f.store.node(secondPlan.planID, second.id)?.state).toBe("accepted")
  const taskIDs = [f.attempt.task_id, second.id]
  await f.runtime.command(
    {
      requestID: "extend-target",
      action: "integration-target",
      planID: f.planID,
      targetBranch: "main",
      expectedTargetHead: f.base,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: taskIDs,
      reason: "One target for a qualified candidate and an ordinary attempt",
    },
    "owner",
  )
  const secondArtifact = f.store.node(secondPlan.planID, second.id)!.artifact!
  const tree = git(f.root, ["rev-parse", `${f.artifact}^{tree}`])
  const head = git(f.root, [
    "commit-tree",
    tree,
    "-p",
    f.artifact,
    "-p",
    secondArtifact,
    "-m",
    "merge: reviewed batch",
  ])
  await acceptIntegrationReview(f, {
    planID: f.planID,
    taskID: f.attempt.task_id,
    taskIDs,
    candidate: head,
  })
  git(f.root, ["merge", "--ff-only", head])
  const receipt = await f.execute({
    ...f.command,
    requestID: "land-batch",
    batchTaskIDs: taskIDs,
    expectedTargetHead: head,
  })
  expect(receipt.integrationIDs).toHaveLength(2)
  const store = new CodeReviewIntegrationStore(f.repository)
  const retained = store.integrations(taskIDs[0]!, 10).integrations[0]!
  const regular = store.integrations(second.id, 10).integrations[0]!
  expect(retained).toMatchObject({
    attemptID: null,
    retainedQualification: { operationID: f.operationID },
    targetAfterRevision: head,
  })
  expect(regular).toMatchObject({ attemptID: ordinary.id, targetAfterRevision: head })
  expect(regular.retainedQualification).toBeUndefined()
  expect(retained.batch).toEqual(regular.batch)
  expect(f.store.attempt(f.attempt.id)).toEqual(f.attempt)
})

test("retained sources refuse absent, unsuccessful, stale and mismatched qualifications", async () => {
  const f = await qualifiedFixture()
  git(f.root, ["merge", "--ff-only", f.artifact])
  await acceptIntegrationReview(f, { planID: f.planID, taskID: f.attempt.task_id })
  const operation = f.store.atomic((db) => retainedVerification(db, f.operationID))!
  const variants = [
    { state: "failed" },
    { state: "cancelled" },
    { state: "task-checks" },
    { projectID: "another-project" },
    { projectDirectory: `${f.root}-other` },
    { planID: crypto.randomUUID() },
    { taskID: crypto.randomUUID() },
    { planRevision: operation.planRevision + 1 },
    { taskRevision: operation.taskRevision + 1 },
    { artifact: f.attempt.artifact },
    { attemptID: crypto.randomUUID() },
    { originalSessionID: "different-session" },
    { originalMessageID: "different-input" },
    { originalWorkspace: `${operation.originalWorkspace}-other` },
    { external: undefined },
    { external: { ...operation.external!, previousArtifact: f.base } },
  ]
  for (const [index, changes] of variants.entries()) {
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_retained_verifications SET state=?,payload=? WHERE id=?")
        .run(
          changes.state ?? "accepted",
          JSON.stringify({ ...operation, ...changes }),
          operation.id,
        ),
    )
    await expect(f.execute({ ...f.command, requestID: `invalid-${index}` })).rejects.toThrow(
      "accepted retained qualification",
    )
  }
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_retained_verifications SET state='accepted',payload=?,task_id=? WHERE id=?",
      )
      .run(JSON.stringify(operation), crypto.randomUUID(), operation.id),
  )
  await expect(f.execute({ ...f.command, requestID: "absent" })).rejects.toThrow(
    "accepted retained qualification",
  )
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_retained_verifications SET task_id=? WHERE id=?")
      .run(operation.taskID, operation.id),
  )
  await expect(
    f.execute({
      ...f.command,
      requestID: "wrong-selection",
      integrationAttempts: [{ taskID: operation.taskID, attemptID: operation.attemptID }],
    }),
  ).rejects.toThrow("does not hold its accepted artifact")
  const reviews = await registeredIntegrationReview(f.runtime)
  const stage = {
    requestID: "ambiguous-review-selection",
    action: "stage",
    planID: f.planID,
    taskID: operation.taskID,
    artifact: f.artifact,
    targetBranch: "main",
    reason: "Do not guess a participant selection",
  }
  const choice = { taskID: operation.taskID, attemptID: operation.attemptID }
  await expect(
    reviews.execute({
      ...stage,
      attemptIDs: [choice, { ...choice, attemptID: crypto.randomUUID() }],
    }),
  ).rejects.toThrow("at most one attempt")
  await expect(
    reviews.execute({
      ...stage,
      requestID: "foreign-review-selection",
      attemptIDs: [{ ...choice, taskID: crypto.randomUUID() }],
    }),
  ).rejects.toThrow("at most one attempt")
  expect(
    new CodeReviewIntegrationStore(f.repository).integrations(operation.taskID, 10).integrations,
  ).toHaveLength(0)
  expect(f.store.attempt(f.attempt.id)).toEqual(f.attempt)
})

test("landing transaction rechecks qualification and native source, rolling back review and target", async () => {
  const f = await qualifiedFixture()
  git(f.root, ["merge", "--ff-only", f.artifact])
  const review = await acceptIntegrationReview(f, { planID: f.planID, taskID: f.attempt.task_id })
  const plan = f.store.plan(f.planID)!
  const proof = await proofForArtifact((read) => f.repository.read(read), f.root, {
    artifact: f.artifact,
    target: f.artifact,
  })
  const managed = (await prepareManagedTargetIntegration({
    store: f.store,
    projectID: f.runtime.projectID,
    plan,
    command: f.command,
    proof,
  }))!
  const landing = await prepareReviewLanding({
    host: f.runtime.host,
    store: f.store,
    plan,
    command: f.command,
    projectID: f.runtime.projectID,
    directory: f.root,
    head: f.artifact,
    before: managed.targetBeforeRevision,
  })
  const operation = f.store.atomic((db) => retainedVerification(db, f.operationID))!
  for (const changes of [
    { state: "failed" },
    { originalMessageID: "changed-after-proof" },
    { id: crypto.randomUUID() },
  ]) {
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_retained_verifications SET payload=?,state=? WHERE id=?")
        .run(
          JSON.stringify({ ...operation, ...changes }),
          changes.state ?? "accepted",
          operation.id,
        ),
    )
    expect(() =>
      f.store.atomic((db) =>
        recordIntegration(
          f.store,
          db,
          plan,
          f.command,
          "owner",
          "main",
          f.artifact,
          f.artifact,
          proof,
          managed,
          f.runtime.projectID,
          landing,
        ),
      ),
    ).toThrow("accepted retained qualification")
    expect(new IntegrationReviewStore(f.repository).get(review.id)?.state).toBe("reported")
    expect(
      new CodeReviewIntegrationStore(f.repository).integrations(f.attempt.task_id, 10).integrations,
    ).toHaveLength(0)
  }
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_retained_verifications SET payload=?,state='accepted' WHERE id=?")
      .run(JSON.stringify(operation), operation.id),
  )
  const replacementID = crypto.randomUUID()
  f.store.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_retained_verifications(id,project_directory,plan_id,task_id,state,payload,cleanup_pending)
     SELECT ?,project_directory,plan_id,task_id,state,json_set(payload,'$.id',?),cleanup_pending
     FROM runner_retained_verifications WHERE id=?`,
      )
      .run(replacementID, replacementID, operation.id),
  )
  expect(() =>
    f.store.atomic((db) =>
      recordIntegration(
        f.store,
        db,
        plan,
        f.command,
        "owner",
        "main",
        f.artifact,
        f.artifact,
        proof,
        managed,
        f.runtime.projectID,
        landing,
      ),
    ),
  ).toThrow("source changed")
  f.store.atomic((db) =>
    db.query("DELETE FROM runner_retained_verifications WHERE id=?").run(replacementID),
  )
  f.store.atomic((db) =>
    db.query("UPDATE runner_attempts SET base_commit=? WHERE id=?").run(f.artifact, f.attempt.id),
  )
  expect(() =>
    f.store.atomic((db) =>
      recordIntegration(
        f.store,
        db,
        plan,
        f.command,
        "owner",
        "main",
        f.artifact,
        f.artifact,
        proof,
        managed,
        f.runtime.projectID,
        landing,
      ),
    ),
  ).toThrow("source changed")
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_attempts SET base_commit=? WHERE id=?")
      .run(f.attempt.base_commit, f.attempt.id),
  )
  expect(await f.execute(f.command)).toHaveProperty("integrationIDs")
})
