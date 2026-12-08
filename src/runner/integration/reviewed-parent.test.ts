import { expect, test } from "bun:test"
import {
  acceptIntegrationReview,
  drive,
  fixture,
  includeArtifact,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { RunnerStore } from "../store.ts"
import { taskHandoff } from "../task-handoff.ts"
import { serveTestGitHubRemote } from "./test-github-remote.ts"
import { git } from "../artifacts.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { installPrDelivery, PrDeliveryStore } from "../pr-delivery/store.ts"

useRuntimeFixtureCleanup()

function commitOn(directory: string, parent: string, message: string): string {
  return git(directory, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    git(directory, ["rev-parse", `${parent}^{tree}`]),
    "-p",
    parent,
    "-m",
    message,
  ])
}

test("an explicitly reviewed parent uses the local integration path before PR enrollment", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    reviewedParents: [[0, 1]],
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID

  await runPlan(f)
  await drive(f.runtime, 3)
  const firstAttempt = f.store.attempts(planID)[0]!
  f.completeWorker(firstAttempt.session_id)
  await drive(f.runtime, 8)
  const parent = f.store.nodes(planID)[0]!
  const child = f.store.nodes(planID)[1]!
  expect(parent.state).toBe("accepted")
  if (!parent.artifact) throw new Error("Parent task did not record an artifact")
  includeArtifact(f, parent.artifact)
  const review = await acceptIntegrationReview(f, {
    planID,
    taskID: parent.task_id,
    targetBranch: "main",
  })
  if (!review.finalCommit) throw new Error("Fixture review did not record a final commit")
  const reviewedCommit = review.finalCommit
  const integrated = await f.runtime.command(
    {
      requestID: "integrate-local-reviewed-parent",
      planID,
      action: "integrated",
      taskID: parent.task_id,
      artifact: parent.artifact,
      targetBranch: "main",
      expectedTargetHead: reviewedCommit,
      reason: "Architect accepts the reviewed parent on the local branch.",
    },
    "owner",
  )
  expect(integrated).toMatchObject({ status: "task-integration-recorded" })
  await f.runtime.tick()
  const childAttempt = f.store
    .attempts(planID)
    .find((attempt) => attempt.task_id === child!.task_id)
  expect(childAttempt).toBeDefined()
  expect(childAttempt!.base_commit).toBe(reviewedCommit)
})

test("a partially enrolled reviewed parent waits, then wakes when its child target is bound", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    reviewedParents: [[0, 1]],
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID

  await runPlan(f)
  await drive(f.runtime, 3)
  const firstAttempt = f.store.attempts(planID)[0]!
  f.completeWorker(firstAttempt.session_id)
  await drive(f.runtime, 8)
  const parent = f.store.nodes(planID)[0]!
  const child = f.store.nodes(planID)[1]!
  expect(parent.state).toBe("accepted")
  if (!parent.artifact) throw new Error("Parent task did not record an artifact")
  const artifact = parent.artifact
  const parentBranch = "feature/partial-parent"
  const childBranch = "feature/partial-child"
  git(f.root, ["remote", "add", "github", "https://github.com/example/lazers.git"])
  serveTestGitHubRemote(f.root)
  git(f.root, ["branch", parentBranch, artifact])
  git(f.root, ["branch", childBranch, artifact])
  const parentTarget = await f.runtime.command(
    {
      requestID: "bind-partial-parent",
      planID,
      action: "integration-target",
      targetBranch: parentBranch,
      expectedTargetHead: artifact,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [parent.task_id],
      targetRemote: "github",
      reason: "Bind the parent PR before its child PR exists.",
    },
    "owner",
  )
  expect(parentTarget).toMatchObject({ status: "integration-target-recorded" })
  const review = await acceptIntegrationReview(f, {
    planID,
    taskID: parent.task_id,
    targetBranch: parentBranch,
  })
  if (!review.finalCommit) throw new Error("Fixture review did not record a final commit")
  const reviewedCommit = review.finalCommit
  const integrated = await f.runtime.command(
    {
      requestID: "integrate-partial-parent",
      planID,
      action: "integrated",
      taskID: parent.task_id,
      artifact,
      targetBranch: parentBranch,
      expectedTargetHead: reviewedCommit,
      reason: "Architect accepts the reviewed parent PR.",
    },
    "owner",
  )
  expect(integrated).toMatchObject({ status: "task-integration-recorded" })
  await f.runtime.tick()
  expect(
    f.store.attempts(planID).find((attempt) => attempt.task_id === child!.task_id),
  ).toBeUndefined()
  expect(f.store.nodes(planID)[1]!.state).toBe("queued")

  const childTarget = await f.runtime.command(
    {
      requestID: "bind-partial-child",
      planID,
      action: "integration-target",
      targetBranch: childBranch,
      expectedTargetHead: artifact,
      targetBaseBranch: parentBranch,
      targetBaseRevision: artifact,
      targetTaskIDs: [child!.task_id],
      targetRemote: "github",
      reason: "Bind the child PR to its reviewed parent branch.",
    },
    "owner",
  )
  expect(childTarget).toMatchObject({ status: "integration-target-recorded" })
  await f.runtime.tick()
  const childAttempt = f.store
    .attempts(planID)
    .find((attempt) => attempt.task_id === child!.task_id)
  expect(childAttempt).toBeDefined()
  expect(childAttempt!.base_commit).toBe(reviewedCommit)
})

test("an unenrolled local target keeps the reviewed-parent dependency on the ordinary proof path", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    reviewedParents: [[0, 1]],
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID

  await runPlan(f)
  await drive(f.runtime, 3)
  const firstAttempt = f.store.attempts(planID)[0]!
  f.completeWorker(firstAttempt.session_id)
  await drive(f.runtime, 8)
  const parent = f.store.nodes(planID)[0]!
  const child = f.store.nodes(planID)[1]!
  expect(parent.state).toBe("accepted")
  if (!parent.artifact) throw new Error("Parent task did not record an artifact")
  const localBranch = "feature/local-reviewed-parent"
  git(f.root, ["branch", localBranch, parent.artifact])
  const target = await f.runtime.command(
    {
      requestID: "bind-local-reviewed-target",
      planID,
      action: "integration-target",
      targetBranch: localBranch,
      expectedTargetHead: parent.artifact,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [parent.task_id, child!.task_id],
      reason: "Bind both tasks to a local target before publishing a PR.",
    },
    "owner",
  )
  expect(target).toMatchObject({ status: "integration-target-recorded" })
  const review = await acceptIntegrationReview(f, {
    planID,
    taskID: parent.task_id,
    targetBranch: localBranch,
  })
  if (!review.finalCommit) throw new Error("Fixture review did not record a final commit")
  const reviewedCommit = review.finalCommit
  const integrated = await f.runtime.command(
    {
      requestID: "integrate-local-target-parent",
      planID,
      action: "integrated",
      taskID: parent.task_id,
      artifact: parent.artifact,
      targetBranch: localBranch,
      expectedTargetHead: reviewedCommit,
      reason: "Architect accepts the reviewed local target.",
    },
    "owner",
  )
  expect(integrated).toMatchObject({ status: "task-integration-recorded" })
  await f.runtime.tick()
  const childAttempt = f.store
    .attempts(planID)
    .find((attempt) => attempt.task_id === child!.task_id)
  expect(childAttempt).toBeDefined()
  expect(childAttempt!.base_commit).toBe(reviewedCommit)
})

test("an explicitly reviewed parent starts its child before remote integration and survives restart", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    reviewedParents: [[0, 1]],
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID

  await runPlan(f)
  await drive(f.runtime, 3)
  const firstAttempt = f.store.attempts(planID)[0]!
  f.completeWorker(firstAttempt.session_id)
  await drive(f.runtime, 8)
  const parent = f.store.nodes(planID)[0]!
  const child = f.store.nodes(planID)[1]!
  expect(parent.state).toBe("accepted")
  if (!parent.artifact) throw new Error("Parent task did not record an artifact")
  const parentArtifact = parent.artifact
  expect(child.state).toBe("queued")

  const targetBranch = "feature/reviewed-parent"
  const childBranch = "feature/reviewed-child"
  git(f.root, ["remote", "add", "github", "https://github.com/example/lazers.git"])
  const bareRemote = `${f.root}/.git/github.git`
  git(f.root, ["init", "--bare", bareRemote])
  git(f.root, ["push", bareRemote, "refs/heads/main:refs/heads/main"])
  serveTestGitHubRemote(f.root, bareRemote)
  git(f.root, ["branch", targetBranch, parentArtifact])
  const integrationCandidate = git(f.root, [
    "commit-tree",
    git(f.root, ["rev-parse", `${parentArtifact}^{tree}`]),
    "-p",
    parentArtifact,
    "-m",
    "Architect integration candidate",
  ])
  git(f.root, ["update-ref", `refs/heads/${targetBranch}`, integrationCandidate])
  git(f.root, ["branch", childBranch, integrationCandidate])
  const parentTarget = await f.runtime.command(
    {
      requestID: "select-reviewed-parent-target",
      planID,
      action: "integration-target",
      targetBranch,
      expectedTargetHead: integrationCandidate,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [parent.task_id],
      targetRemote: "github",
      reason: "Bind the parent to its local PR target.",
    },
    "owner",
  )
  expect(parentTarget).toMatchObject({ status: "integration-target-recorded" })
  const bindChild = {
    requestID: "select-reviewed-child-target",
    planID,
    action: "integration-target",
    targetBranch: childBranch,
    expectedTargetHead: integrationCandidate,
    targetBaseBranch: targetBranch,
    targetBaseRevision: integrationCandidate,
    targetTaskIDs: [child.task_id],
    targetRemote: "github",
    reason: "Bind the child to the reviewed parent branch.",
  } as const
  await expect(
    f.runtime.command(
      {
        ...bindChild,
        requestID: "wrong-base",
        targetBaseBranch: "main",
        targetBaseRevision: f.base,
      },
      "owner",
    ),
  ).rejects.toThrow("landing parent's branch")
  const childTarget = await f.runtime.command(bindChild, "owner")
  f.repository.atomic((db) => {
    db.query("DELETE FROM runner_reviewed_parent_refs WHERE child_plan_id=?").run(planID)
    db.exec("UPDATE schema_modules SET generation=33 WHERE module='runner'")
  })
  await new RunnerStore(f.repository).transitionIndexes
  f.repository.atomic((db) => {
    db.exec(`
      CREATE TEMP TRIGGER detect_repeated_backfill BEFORE INSERT ON runner_reviewed_parent_refs
      BEGIN SELECT RAISE(ABORT, 'generation 34 stack relationships already indexed'); END;
      DROP INDEX runner_evidence_attempt_kind;
      UPDATE schema_modules SET generation=34 WHERE module='runner';
    `)
  })
  await new RunnerStore(f.repository).transitionIndexes
  expect(
    f.repository.read((db) =>
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='runner_evidence_attempt_kind'",
        )
        .get(),
    ),
  ).toBeTruthy()
  f.repository.atomic((db) => db.exec("DROP TRIGGER detect_repeated_backfill"))
  const plannedRelations = (taskID: string) =>
    f.repository.read(
      (db) => taskHandoff(db, { projectDirectory: f.root, planID, taskID })?.stackRelations,
    )
  expect(plannedRelations(parent.task_id)?.reviewedChildTaskIDs).toEqual([child.task_id])
  expect(plannedRelations(child.task_id)?.reviewedParentTaskID).toBe(parent.task_id)
  expect(childTarget).toMatchObject({ status: "integration-target-recorded" })
  const review = await acceptIntegrationReview(f, { planID, taskID: parent.task_id, targetBranch })
  if (!review.finalCommit) throw new Error("Fixture review did not record a final commit")
  const reviewedCommit = review.finalCommit
  expect(reviewedCommit).toBe(integrationCandidate)
  await f.runtime.tick()
  expect(f.store.nodes(planID)[1]!.state).toBe("queued")
  const integrated = await f.runtime.command(
    {
      requestID: "integrate-reviewed-parent",
      planID,
      action: "integrated",
      taskID: parent.task_id,
      artifact: parentArtifact,
      targetBranch,
      expectedTargetHead: reviewedCommit,
      reason: "Architect accepts the reviewed local parent head.",
    },
    "owner",
  )
  expect(integrated).toMatchObject({ status: "task-integration-recorded" })
  const landing = f.store.latestTransition<Record<string, unknown>>(
    planID,
    parent.task_id,
    "TASK_INTEGRATION_RECORDED",
  )
  expect(landing).toMatchObject({
    integrationReviewID: review.id,
    auditorFinalCommit: reviewedCommit,
  })
  const movedParent = git(f.root, [
    "commit-tree",
    git(f.root, ["rev-parse", `${parentArtifact}^{tree}`]),
    "-p",
    reviewedCommit,
    "-m",
    "Advance the parent branch after local acceptance",
  ])
  git(f.root, ["update-ref", `refs/heads/${targetBranch}`, movedParent])

  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  let childPrompted = false
  const prompt = f.host.prompt
  f.host.prompt = async (input) => {
    const attempt = reopened.store
      .attempts(planID)
      .find((candidate) => candidate.task_id === child.task_id)
    if (attempt) {
      childPrompted = true
      expect(attempt.base_commit).toBe(reviewedCommit)
      expect(git(input.directory, ["rev-parse", "HEAD"])).toBe(reviewedCommit)
    }
    await prompt(input)
  }
  await reopened.runtime.tick()
  await drive(reopened.runtime, 3)
  expect(childPrompted).toBe(true)
  expect(
    reopened.store.attempts(planID).find((attempt) => attempt.task_id === child.task_id)
      ?.base_commit,
  ).toBe(reviewedCommit)
  expect(movedParent).not.toBe(reviewedCommit)
  expect(parentArtifact).not.toBe(reviewedCommit)
})

test("a child in a second plan dispatches from its unpublished reviewed parent target", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const parentPlanID = f.receipt.planID
  await runPlan(f, parentPlanID, "run-parent-for-cross-plan")
  await drive(f.runtime, 3)
  const parentAttempt = f.store.attempts(parentPlanID)[0]!
  f.completeWorker(parentAttempt.session_id)
  await drive(f.runtime, 8)
  const parent = f.store.nodes(parentPlanID)[0]!
  expect(parent.state).toBe("accepted")
  const artifact = parent.artifact
  if (!artifact) throw new Error("Parent task did not record an artifact")

  const child = f.createTask("b", "b.txt")
  const childPlan = await f.runtime.submitPlan(
    {
      ...f.input,
      requestID: "cross-plan-child",
      nodes: [{ taskID: child.id, revision: 1, reviewedParentTaskID: parent.task_id }],
      dependencies: [],
      integrationOrder: [child.id],
      workspaceMode: "isolated",
    },
    "owner",
  )
  if (!("planID" in childPlan) || typeof childPlan.planID !== "string")
    throw new Error(JSON.stringify(childPlan))
  await runPlan(f, childPlan.planID, "run-cross-plan-child")
  await f.runtime.tick()
  expect(f.store.attempts(childPlan.planID)).toHaveLength(0)

  const parentBranch = "stack/parent"
  const childBranch = "stack/child"
  const bareRemote = `${f.root}/.git/github.git`
  git(f.root, ["remote", "add", "github", "https://github.com/example/lazers.git"])
  git(f.root, ["init", "--bare", bareRemote])
  git(f.root, ["push", bareRemote, "refs/heads/main:refs/heads/main"])
  serveTestGitHubRemote(f.root, bareRemote)
  git(f.root, ["branch", parentBranch, artifact])
  git(f.root, ["branch", childBranch, artifact])
  const parentTarget = await f.runtime.command(
    {
      requestID: "cross-plan-parent-target",
      planID: parentPlanID,
      action: "integration-target",
      targetBranch: parentBranch,
      expectedTargetHead: artifact,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [parent.task_id],
      targetRemote: "github",
      landingTaskID: parent.task_id,
      reason: "Bind the parent stack layer.",
    },
    "owner",
  )
  expect(parentTarget).toMatchObject({ status: "integration-target-recorded" })
  const review = await acceptIntegrationReview(f, {
    planID: parentPlanID,
    taskID: parent.task_id,
    targetBranch: parentBranch,
  })
  if (!review.finalCommit) throw new Error("Parent review did not record a final commit")
  const integrated = await f.runtime.command(
    {
      requestID: "cross-plan-parent-integrated",
      planID: parentPlanID,
      action: "integrated",
      taskID: parent.task_id,
      artifact,
      targetBranch: parentBranch,
      expectedTargetHead: review.finalCommit,
      reason: "Accept the parent before publication.",
    },
    "owner",
  )
  expect(integrated).toMatchObject({ status: "task-integration-recorded" })
  const childTarget = await f.runtime.command(
    {
      requestID: "cross-plan-child-target",
      planID: childPlan.planID,
      action: "integration-target",
      targetBranch: childBranch,
      expectedTargetHead: artifact,
      targetBaseBranch: parentBranch,
      targetBaseRevision: artifact,
      targetTaskIDs: [child.id],
      targetRemote: "github",
      landingTaskID: child.id,
      reason: "Bind the child above the unpublished parent.",
    },
    "owner",
  )
  expect(childTarget).toMatchObject({ status: "integration-target-recorded" })
  await f.runtime.tick()
  const childAttempt = f.store.attempts(childPlan.planID)[0]
  expect(childAttempt).toBeDefined()
  expect(childAttempt?.base_commit).toBe(review.finalCommit)
  const handoffs = f.repository.read((db) => ({
    parent: taskHandoff(db, {
      projectDirectory: f.root,
      planID: parentPlanID,
      taskID: parent.task_id,
    }),
    child: taskHandoff(db, {
      projectDirectory: f.root,
      planID: childPlan.planID,
      taskID: child.id,
    }),
  }))
  expect(handoffs.parent?.stackRelations?.reviewedChildTaskIDs).toContain(child.id)
  expect(handoffs.child?.stackRelations?.reviewedParentTaskID).toBe(parent.task_id)
})

test.each(["target metadata", "delivery record"] as const)(
  "%s identifies a published parent that needs a live remote ref",
  async (source) => {
    const f = fixture({
      delayed: true,
      reviewedParents: [[0, 1]],
      taskFiles: [
        { name: "parent", path: "parent.txt" },
        { name: "child", path: "child.txt" },
      ],
    })
    const planID = f.receipt.planID
    const parent = f.tasks[0]!
    const child = f.tasks[1]!
    const parentBranch = "feature/published-parent"
    const childBranch = "feature/published-child"
    const bareRemote = `${f.root}/.git/github.git`
    const remoteParentHead = commitOn(f.root, f.base, "Advance the published parent remotely")
    const childHead = commitOn(f.root, remoteParentHead, "Add the child's target head")

    git(f.root, ["init", "--bare", "--initial-branch=main", bareRemote])
    git(f.root, ["push", bareRemote, `${f.base}:refs/heads/main`])
    git(f.root, ["remote", "add", "github", "https://github.com/example/lazers.git"])
    serveTestGitHubRemote(f.root, bareRemote)
    git(f.root, ["branch", parentBranch, f.base])
    git(f.root, ["branch", childBranch, childHead])
    const parentTargetCommand = {
      requestID: "enroll-published-parent",
      planID,
      action: "integration-target" as const,
      targetBranch: parentBranch,
      expectedTargetHead: f.base,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [parent.id],
      targetRemote: "github",
      landingTaskID: parent.id,
      reason: "Bind the parent landing to its published PR.",
    }
    await f.runtime.command(parentTargetCommand, "owner")
    const targets = new CodeReviewIntegrationTargetStore(f.repository)
    const target = targets.targetByBranch(parentBranch)!.target
    const pullRequest = {
      id: "PR_published_parent",
      number: 59,
      url: "https://github.com/example/lazers/pull/59",
      title: "Published parent",
    }
    if (source === "target metadata")
      f.repository.atomic((db) => targets.bindPullRequestIn(db, target.id, pullRequest))
    else {
      installPrDelivery(f.repository)
      new PrDeliveryStore(f.repository).bind({
        projectDirectory: f.repository.projectDirectory,
        taskID: parent.id,
        targetID: target.id,
        remote: "github",
        repository: "github.com/example/lazers",
        pullRequestID: pullRequest.id,
        pullRequestNumber: pullRequest.number,
        pullRequestURL: pullRequest.url,
        branch: parentBranch,
        baseBranch: "main",
        baseRevision: f.base,
        reviewedHead: remoteParentHead,
      })
    }

    const childTargetCommand = {
      requestID: "enroll-child-with-missing-parent-ref",
      planID,
      action: "integration-target" as const,
      targetBranch: childBranch,
      expectedTargetHead: childHead,
      targetBaseBranch: parentBranch,
      targetBaseRevision: remoteParentHead,
      targetTaskIDs: [child.id],
      targetRemote: "github",
      landingTaskID: child.id,
      reason: "Bind the child to the published parent PR.",
    }
    git(f.root, ["push", bareRemote, `${remoteParentHead}:refs/heads/${parentBranch}`])
    await expect(
      f.runtime.command(
        {
          ...childTargetCommand,
          requestID: "enroll-child-at-stale-local-parent",
          targetBaseRevision: f.base,
        },
        "owner",
      ),
    ).rejects.toThrow(`read refs/heads/${parentBranch} on github`)
    expect(targets.targetByBranch(childBranch)).toBeUndefined()

    git(f.root, ["push", bareRemote, `:refs/heads/${parentBranch}`])
    await expect(f.runtime.command(childTargetCommand, "owner")).rejects.toThrow(
      `Remote github does not advertise refs/heads/${parentBranch}`,
    )
    expect(targets.targetByBranch(childBranch)).toBeUndefined()

    git(f.root, ["push", bareRemote, `${remoteParentHead}:refs/heads/${parentBranch}`])
    await f.runtime.command(
      { ...childTargetCommand, requestID: "enroll-child-from-live-parent-ref" },
      "owner",
    )
    expect(targets.targetByBranch(childBranch)).toMatchObject({
      target: {
        baseBranch: parentBranch,
        baseRevision: remoteParentHead,
        remote: "github",
        repository: "github.com/example/lazers",
      },
    })
  },
)
