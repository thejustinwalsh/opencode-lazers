import { expect, test } from "bun:test"
import { fixture, reopenRuntime, useRuntimeFixtureCleanup } from "../runtime.fixture.ts"
import { git } from "../artifacts.ts"
import { PrDeliveryStore, installPrDeliverySchema } from "./store.ts"
import { remindPrCheck } from "./check-decision.ts"
import type { PullRequestSnapshot } from "../stack-watch/host.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
useRuntimeFixtureCleanup()

function failedCheck() {
  const remote: PullRequestSnapshot = {
    repository: "github.com/acme/project",
    url: "https://github.com/acme/project/pull/12",
    number: 12,
    branch: "ci-fix",
    base: "main",
    state: "OPEN",
    head: "",
    mergedAt: null,
    draft: true,
  }
  const f = fixture({
    stackWatchHost: {
      observeStack: async () => {
        throw Error("unexpected stack lookup")
      },
      observePullRequest: async () => remote,
    },
  })
  remote.head = f.base
  const targetID = crypto.randomUUID(),
    taskID = f.tasks[0]!.id,
    actionID = crypto.randomUUID()
  const action = {
    projectDirectory: f.root,
    id: actionID,
    kind: "checkFailed",
    targetID,
    taskID,
    head: f.base,
    pullRequestNumber: 12,
    pullRequestURL: remote.url,
    brief: "Project tests failed on attempt 2",
  }
  new CodeReviewIntegrationTargetStore(f.repository)
  f.store.atomic((db) => {
    installPrDeliverySchema(db)
    db.query(
      `INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,repository,landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'manual','independent',?,?,1,1)`,
    ).run(
      f.root,
      targetID,
      "project",
      remote.branch,
      remote.base,
      f.base,
      "github",
      remote.repository,
      taskID,
      JSON.stringify({ id: "PR_12", number: 12, url: remote.url, title: "CI fix" }),
      f.base,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,0)").run(
      f.root,
      targetID,
      taskID,
    )
    db.query(
      "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json) VALUES(?,?,?,?)",
    ).run(actionID, f.root, targetID, JSON.stringify(action))
    installPrDeliverySchema(db)
    db.query("DELETE FROM runner_pr_review_actions WHERE id=?").run(actionID)
  })
  const tool = "lz-complete-architect-task" as const
  const call = (input: object, session = "owner", runtime = f.runtime) =>
    runtime.submitTaskResult(
      tool,
      {
        actionID,
        taskID,
        commit: remote.head,
        summary: "Check the tool schema rendering",
        ...input,
      },
      session,
      "architect",
      "assistant",
    )
  return { f, remote, action, call }
}

test("an Architect's fix follows the published descendant across outbox replacement and replay", async () => {
  const { f, remote, call, action } = failedCheck()
  await expect(call({ outcome: "fixed" })).rejects.toThrow("Publish the corrected commit")
  git(f.root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "test: verify updated CI candidate",
  ])
  const commit = git(f.root, ["rev-parse", "HEAD"])
  await expect(call({ outcome: "fixed", commit })).rejects.toThrow("current PR")
  remote.head = commit
  f.sessions.set("other", { ...f.sessions.get("owner")!, id: "other" })
  await expect(call({ outcome: "fixed" }, "other")).rejects.toThrow("bound Architect")
  const reply = await call({ outcome: "fixed" })
  expect(reply).toMatchObject({ outcome: "fixed", commit })
  const reopened = reopenRuntime(f)
  expect(await call({ outcome: "fixed" }, "owner", reopened.runtime)).toEqual(reply)
  expect(new PrDeliveryStore(f.repository).read(f.root, action.targetID)).toMatchObject({
    reviewedHead: commit,
    state: "bound",
  })
  expect(f.store.attempts(f.receipt.planID)).toHaveLength(0)
})

for (const [outcome, role] of [
  ["request-audit", "auditor"],
  ["request-verification", "verifier"],
] as const)
  test(outcome + " admits a single isolated specialist at the PR head", async () => {
    const { f, call } = failedCheck()
    const reply = (await call({ outcome })) as { specialistTaskID: string; planID: string }
    expect(reply.specialistTaskID).toBeTruthy()
    const plan = f.store.plan(reply.planID)!
    expect(JSON.parse(plan.body)).toMatchObject({
      baseCommit: f.base,
      workspaceMode: "isolated",
      nodes: [{ taskID: reply.specialistTaskID, workerAgent: role }],
    })
    expect(plan.state).not.toBe("draft")
    expect(await call({ outcome })).toEqual(reply)
  })

function reminderFixture() {
  const fixture = failedCheck()
  const { f, action } = fixture
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_pr_check_decisions SET notified_session='owner' WHERE action_id=?")
      .run(action.id),
  )
  const owner = f.sessions.get("owner")!
  const turn = { state: "completed" as const, inputID: "msg_lazers_review_" + action.id }
  owner.turn = turn
  return { ...fixture, owner, turn }
}

test("the missing decision reminder only follows the original settled Architect alert", async () => {
  const { f, action, owner, turn } = reminderFixture()
  owner.pendingForms = 1
  expect(await remindPrCheck(f.runtime, "owner")).toBe(false)
  owner.pendingForms = 0
  expect(await remindPrCheck(f.runtime, "owner")).toBe(true)
  expect(f.notifications).toMatchObject([
    { sessionID: "owner", id: "msg_lazers_check_reminder_" + action.id, resume: true },
  ])
  turn.inputID = "msg_lazers_check_reminder_" + action.id
  expect(await remindPrCheck(f.runtime, "owner")).toBe(false)
})

test("a PR check decision resolved during target lookup cannot enqueue a reminder", async () => {
  const { f, action, call } = reminderFixture()
  const notify = f.runtime.host.notify
  f.runtime.host.notify = async (input, beforeSubmit) => {
    // Resolve the decision while native notify would be awaiting target lookup.
    await call({ outcome: "request-verification" })
    beforeSubmit?.()
    await notify(input)
  }
  expect(await remindPrCheck(f.runtime, "owner")).toBe(false)
  expect(f.notifications.some(({ id }) => id === "msg_lazers_check_reminder_" + action.id)).toBe(
    false,
  )
})
