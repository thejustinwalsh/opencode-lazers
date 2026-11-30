import { recordCompletedReview } from "../integration-review/fixture.ts"
import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CodeReviewIntegrationTargetStore } from "../../src/code-review/integrations/target-store.ts"
import {
  drive,
  fixture,
  reopenRuntime,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"
import { git } from "../../src/runner/artifacts.ts"

useRuntimeFixtureCleanup()

test("a restarted feature-home plan integrates from an out-of-home Architect and preserves its PR base", async () => {
  const f = fixture({
    shared: true,
    startOnly: true,
    delayed: true,
    independent: true,
    taskFiles: [{ name: "landed", path: "landed.txt" }],
  })
  const home = join(`${f.root}.worktrees`, "feature-pr")
  mkdirSync(join(f.root, ".git", "info"), { recursive: true })
  appendFileSync(join(f.root, ".git", "info", "exclude"), "\n/.opencode/preferences.json\n")
  git(f.root, ["worktree", "add", "-b", "feature/pr-42", home, f.base])
  mkdirSync(join(home, ".opencode"), { recursive: true })
  writeFileSync(join(home, "feature-marker.txt"), "feature base\n")
  git(home, ["add", "feature-marker.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "feature PR base",
  ])
  writeFileSync(join(home, ".opencode", "preferences.json"), '{"theme":"local"}\n')
  const featureHead = git(home, ["rev-parse", "HEAD"])
  const mainHead = git(f.root, ["rev-parse", "HEAD"])
  f.sessions.get("owner")!.directory = home

  const { baseCommit: _oldBase, ...input } = f.inputFor(f.tasks)
  const submitted = await f.runtime.submitPlan(input, "owner")
  if (!("planID" in submitted)) throw new Error("Plan submission did not return a plan")
  const planID = submitted.planID
  const taskID = f.tasks[0]!.id
  await f.runtime.command(
    {
      requestID: "select-existing-pr",
      planID,
      action: "integration-target",
      targetBranch: "feature/pr-42",
      expectedTargetHead: featureHead,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [taskID],
      targetPullRequest: {
        id: "github:example/repository#42",
        number: 42,
        url: "https://github.com/example/repository/pull/42",
        title: "Feature PR",
      },
      reason: "Bind this plan to the existing feature PR.",
    },
    "owner",
  )

  const starter = {
    ...f.sessions.get("owner")!,
    id: "starter-in-main",
    directory: f.root,
  }
  f.sessions.set(starter.id, starter)
  f.sessions.delete("owner")
  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  await reopened.runtime.startTask({ taskID, revision: 1, sessionID: starter.id })
  await drive(reopened.runtime, 2)
  const attempt = reopened.store.attempts(planID)[0]!
  expect(attempt.workspace).toBe(home)
  expect(attempt.base_commit).toBe(featureHead)
  expect(reopened.store.continuation(planID)?.directory).toBe(home)
  expect(f.sessions.get(reopened.store.plan(planID)!.owner)?.directory).toBe(home)
  f.completeWorker(attempt.session_id)
  await drive(reopened.runtime, 5)
  const node = reopened.store.nodes(planID)[0]!
  expect(node.state).toBe("accepted")
  expect(node.artifact).toBe(git(home, ["rev-parse", "HEAD"]))

  // The Architect's session can remain in the canonical checkout; Git proofs
  // and integration must still resolve through the plan's saved feature home.
  starter.directory = f.root
  const targetHead = git(home, ["rev-parse", "refs/heads/feature/pr-42"])
  await recordCompletedReview(reopened.store, {
    planID,
    taskID,
    artifact: node.artifact!,
    targetBranch: "feature/pr-42",
  })
  await reopened.runtime.command(
    {
      requestID: "record-task-landing",
      planID,
      action: "integrated",
      taskID,
      artifact: node.artifact!,
      targetBranch: "feature/pr-42",
      expectedTargetHead: targetHead,
      reason: "Record the task on its selected feature PR branch.",
    },
    starter.id,
  )
  const target = new CodeReviewIntegrationTargetStore(f.repository).targetForTask(taskID)
  expect(target).toMatchObject({
    observedHead: targetHead,
    target: {
      branch: "feature/pr-42",
      pullRequest: {
        number: 42,
        url: "https://github.com/example/repository/pull/42",
      },
    },
  })

  const artifact = reopened.store.plan(planID)!.artifact!
  await recordCompletedReview(reopened.store, {
    planID,
    artifact,
    targetBranch: "feature/pr-42",
  })
  await reopened.runtime.command(
    {
      requestID: "record-plan-landing",
      planID,
      action: "integrated",
      artifact,
      targetBranch: "feature/pr-42",
      expectedTargetHead: targetHead,
      reason: "Complete the plan on its selected feature PR branch.",
    },
    starter.id,
  )
  await drive(reopened.runtime, 4)

  expect(reopened.store.plan(planID)?.state).toBe("integrated")
  expect(git(f.root, ["rev-parse", "HEAD"])).toBe(mainHead)
  expect(git(f.root, ["branch", "--show-current"])).toBe("main")
  expect(git(home, ["branch", "--show-current"])).toBe("feature/pr-42")
  expect(git(home, ["show", "HEAD:landed.txt"])).toBe("landed")
  expect(await Bun.file(join(home, ".opencode", "preferences.json")).text()).toBe(
    '{"theme":"local"}\n',
  )
  expect((await f.host.worktrees()).sort()).toEqual([f.root, home].sort())
  expect(new CodeReviewIntegrationTargetStore(f.repository).targetForTask(taskID)).toMatchObject({
    target: {
      branch: "feature/pr-42",
      pullRequest: { number: 42, url: "https://github.com/example/repository/pull/42" },
    },
  })
})
