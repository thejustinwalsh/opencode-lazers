import { expect, test } from "bun:test"
import { git } from "../artifacts.ts"
import {
  capacityLimit,
  drive,
  fixture,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { serveTestGitHubRemote } from "./test-github-remote.ts"

useRuntimeFixtureCleanup()

async function enrollTarget(
  f: ReturnType<typeof fixture>,
  taskIDs: string[],
  branch: string,
  requestID: string,
) {
  if (!git(f.root, ["remote"]).split("\n").includes("github"))
    git(f.root, ["remote", "add", "github", "https://github.com/example/project.git"])
  serveTestGitHubRemote(f.root)
  const baseBranch = branch === "main" ? "trunk" : "main"
  git(f.root, ["branch", branch === "main" ? baseBranch : branch, f.base])
  return f.runtime.command(
    {
      requestID,
      action: "integration-target",
      planID: f.receipt.planID,
      targetBranch: branch,
      expectedTargetHead: f.base,
      targetBaseBranch: baseBranch,
      targetBaseRevision: f.base,
      targetTaskIDs: taskIDs,
      targetRemote: "github",
      landingTaskID: taskIDs[0],
      mergePolicy: "manual",
      stackPolicy: "independent",
      reason: "Enroll this task in its independently deliverable PR target",
    },
    "owner",
  )
}

test("independent PR targets admit overlapping work in separate worktrees", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    independent: true,
    checkCommand: "true",
    combinedCheckCommand: "true",
    taskFiles: [
      { name: "first", path: "shared.txt", scope: ["shared.txt"] },
      { name: "second", path: "shared.txt", scope: ["shared.txt"] },
    ],
  })
  await enrollTarget(f, [f.tasks[0]!.id], "pr/first", "enroll-first")
  await enrollTarget(f, [f.tasks[1]!.id], "pr/second", "enroll-second")
  await capacityLimit(f, 2)

  await runPlan(f)
  await drive(f.runtime, 4)

  const attempts = f.store.attempts(f.receipt.planID)
  expect(attempts).toHaveLength(2)
  expect(attempts.every((attempt) => attempt.state === "running")).toBe(true)
  expect(new Set(attempts.map((attempt) => attempt.workspace)).size).toBe(2)
  expect(attempts.map((attempt) => attempt.base_commit)).toEqual([f.base, f.base])
})

test("a shared checkout runs one task at a time on its enrolled landing target", async () => {
  const f = fixture({
    shared: true,
    delayed: true,
    commit: true,
    independent: true,
    checkCommand: "true",
    combinedCheckCommand: "true",
    taskFiles: [
      { name: "first", path: "shared.txt", scope: ["shared.txt"] },
      { name: "second", path: "shared.txt", scope: ["shared.txt"] },
    ],
  })
  await enrollTarget(f, [f.tasks[0]!.id, f.tasks[1]!.id], "main", "enroll-shared-tasks")
  await capacityLimit(f, 2)

  await runPlan(f)
  await drive(f.runtime, 4)

  expect(f.store.attempts(f.receipt.planID)).toHaveLength(1)
  expect(f.store.attempts(f.receipt.planID)[0]!.state).toBe("running")
})

test("unenrolled overlapping tasks retain serialized legacy scheduling", async () => {
  const f = fixture({
    delayed: true,
    commit: true,
    independent: true,
    checkCommand: "true",
    combinedCheckCommand: "true",
    taskFiles: [
      { name: "first", path: "shared.txt", scope: ["shared.txt"] },
      { name: "second", path: "shared.txt", scope: ["shared.txt"] },
    ],
  })

  await runPlan(f)
  await drive(f.runtime, 4)

  expect(f.store.attempts(f.receipt.planID)).toHaveLength(1)
  expect(f.store.attempts(f.receipt.planID)[0]!.state).toBe("running")
})
