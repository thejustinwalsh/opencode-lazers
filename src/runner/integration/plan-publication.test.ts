import { expect, test } from "bun:test"
import { PublicationStore } from "../publication/store.ts"
import { githubPublicationHost } from "../publication/production.ts"
import type { HostCommand } from "../publication/host.ts"
import type { PublicationHost } from "../publication/service.ts"
import { databaseChanges } from "../../database-events.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import {
  acceptIntegrationReview,
  drive,
  fixture,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { git } from "../artifacts.ts"
import { taskHandoff } from "../task-handoff.ts"
import { serveTestGitHubRemote } from "./test-github-remote.ts"

useRuntimeFixtureCleanup()

function observePublicationState(
  repository: ReturnType<typeof fixture>["repository"],
  projectDirectory: string,
  targetID: string,
  state: "queued" | "published",
) {
  const observed = Promise.withResolvers<void>()
  const unsubscribe = databaseChanges.subscribeTables(repository.path, (tables) => {
    if (!tables.has("runner_publications")) return
    const row = new PublicationStore(repository).read(projectDirectory, targetID)
    if (row?.state === state) observed.resolve()
  })
  return { done: observed.promise, unsubscribe }
}

async function runPublicationScenario(taskScoped: boolean) {
  let now = Date.now()
  let baseRevision = ""
  let remoteHead: string | undefined
  let pullRequest: Record<string, unknown> | undefined
  let createCount = 0
  let pushCount = 0
  let createSeen = false
  let lostPullRequestRead = true
  const createStarted = Promise.withResolvers<void>()
  const releaseCreate = Promise.withResolvers<void>()
  const command: HostCommand = async (_directory, executable, args) => {
    if (executable === "git" && args[0] === "remote" && args[1] === "get-url")
      return {
        code: 0,
        stdout: args.includes("--push")
          ? "git@github.com:example/project.git"
          : "https://github.com/example/project.git",
        stderr: "",
      }
    if (executable === "git" && args[0] === "check-ref-format")
      return { code: 0, stdout: "", stderr: "" }
    if (executable === "git" && args[0] === "cat-file") return { code: 0, stdout: "", stderr: "" }
    if (executable === "git" && args[0] === "merge-base") return { code: 0, stdout: "", stderr: "" }
    if (executable === "git" && args[0] === "ls-remote") {
      const branch = args.at(-1)?.replace("refs/heads/", "")
      const head = branch === "main" ? baseRevision : remoteHead
      return { code: 0, stdout: head ? `${head} refs/heads/${branch}` : "", stderr: "" }
    }
    if (executable === "git" && args[0] === "push") {
      const refspec = args.at(-1)!
      remoteHead = refspec.split(":", 1)[0]
      pushCount++
      return { code: 0, stdout: "", stderr: "" }
    }
    if (executable === "gh" && args[0] === "pr" && args[1] === "list") {
      if (!createSeen) return { code: 0, stdout: "[]", stderr: "" }
      if (lostPullRequestRead) {
        lostPullRequestRead = false
        return { code: 0, stdout: "[]", stderr: "" }
      }
      return { code: 0, stdout: JSON.stringify(pullRequest ? [pullRequest] : []), stderr: "" }
    }
    if (executable === "gh" && args[0] === "pr" && args[1] === "create") {
      createCount++
      createSeen = true
      createStarted.resolve()
      await releaseCreate.promise
      pullRequest = {
        id: "PR_publication_1",
        number: 1,
        url: "https://github.com/example/project/pull/1",
        title: "PROJ-1 · Implement a",
        state: "OPEN",
        isDraft: true,
        baseRefName: "main",
        headRefName: "feature/plan-publication",
        headRefOid: remoteHead,
        headRepository: { nameWithOwner: "example/project" },
        isCrossRepository: false,
      }
      const result = {
        code: 1,
        stdout: "",
        stderr: "connection lost",
      }
      return result
    }
    if (executable === "gh" && args[0] === "pr" && args[1] === "view")
      return { code: 0, stdout: JSON.stringify(pullRequest), stderr: "" }
    return { code: 1, stdout: "", stderr: "unexpected command" }
  }
  const publicationDelegate: { publish?: PublicationHost["publish"] } = {}
  const publicationHost: PublicationHost = {
    publish: (...args) => {
      if (!publicationDelegate.publish) throw new Error("Publication host is not ready")
      return publicationDelegate.publish(...args)
    },
  }
  const f = fixture({
    delayed: true,
    commit: true,
    now: () => now,
    publicationHost,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  baseRevision = f.base
  serveTestGitHubRemote(f.root)
  publicationDelegate.publish = githubPublicationHost(f.repository, command).publish
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 3)
  const attempt = f.store.attempts(planID)[0]!
  f.completeWorker(attempt.session_id)
  await drive(f.runtime, 8)
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("accepted")
  const artifact = plan.artifact!
  const branch = "feature/plan-publication"
  git(f.root, ["remote", "add", "github", "https://github.com/example/project.git"])
  git(f.root, ["branch", branch, artifact])
  await f.runtime.command(
    {
      requestID: "enroll-plan-publication",
      planID,
      action: "integration-target",
      targetBranch: branch,
      expectedTargetHead: artifact,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [f.tasks[0]!.id],
      targetRemote: "github",
      landingTaskID: f.tasks[0]!.id,
      reason: "Bind the plan landing to its PR owner.",
    },
    "owner",
  )
  const review = await acceptIntegrationReview(f, {
    planID,
    targetBranch: branch,
    ...(taskScoped ? { taskID: f.tasks[0]!.id } : {}),
  })
  if (!review.finalCommit) throw new Error("Fixture review did not record a final commit")
  const result = await f.runtime.command(
    {
      requestID: "land-plan-publication",
      planID,
      action: "integrated",
      ...(taskScoped ? { taskID: f.tasks[0]!.id } : {}),
      artifact,
      targetBranch: branch,
      expectedTargetHead: artifact,
      reason: "Record the reviewed plan landing.",
    },
    "owner",
  )
  expect(result).toMatchObject({
    status: taskScoped ? "task-integration-recorded" : "cleanup-requested",
  })
  const target = new CodeReviewIntegrationTargetStore(f.repository).targetByBranch(branch)!
  expect(new PublicationStore(f.repository).read(f.root, target.target.id)).toMatchObject({
    targetID: target.target.id,
    state: "queued",
    reviewedCommit: review.finalCommit,
  })

  now = Date.now()
  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  const publicationChanged = observePublicationState(
    reopened.store.repository,
    f.root,
    target.target.id,
    "queued",
  )
  const publicationTick = reopened.runtime.tick()
  try {
    try {
      await Promise.all([createStarted.promise, publicationTick])
    } finally {
      releaseCreate.resolve()
    }
    await publicationChanged.done
  } finally {
    publicationChanged.unsubscribe()
  }
  const queued = new PublicationStore(reopened.store.repository).read(f.root, target.target.id)
  expect(pushCount).toBe(1)
  expect(createCount).toBe(1)
  expect(queued).toMatchObject({
    state: "queued",
    attempts: 1,
  })
  await reopened.runtime.stop()

  now += 1_000
  const retry = reopenRuntime(f)
  const published = observePublicationState(
    retry.store.repository,
    f.root,
    target.target.id,
    "published",
  )
  try {
    await retry.runtime.tick()
    await published.done
  } finally {
    published.unsubscribe()
    await retry.runtime.stop()
  }
  expect(pushCount).toBe(1)
  expect(createCount).toBe(1)
  expect(new PublicationStore(retry.store.repository).read(f.root, target.target.id)).toMatchObject(
    {
      state: "published",
      reviewedCommit: review.finalCommit,
    },
  )
  expect(
    new CodeReviewIntegrationTargetStore(retry.store.repository).target(target.target.id)?.target
      .pullRequest,
  ).toMatchObject({
    id: "PR_publication_1",
    number: 1,
  })
  const handoff = retry.store.repository.read((db) =>
    taskHandoff(db, { projectDirectory: f.root, taskID: f.tasks[0]!.id, planID }),
  )
  expect(handoff?.target).toMatchObject({
    pullRequest: { id: "PR_publication_1", number: 1 },
    publication: { state: "published", reviewedCommit: review.finalCommit },
  })
}

test("enrolled whole-plan and task-scoped landings publish once across restart", async () => {
  await runPublicationScenario(false)
  await runPublicationScenario(true)
})
