import { expect, test } from "bun:test"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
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
  registeredPlanCommand,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { combineArtifacts, git } from "../artifacts.ts"
import { planClosedByTaskDeliveries } from "./merged-delivery.ts"
import { RECOVERY_STALE_MS } from "../recovery-bundle.ts"
import { taskHandoff } from "../task-handoff.ts"
import { serveTestGitHubRemote } from "./test-github-remote.ts"
import type { PrDeliveryHost } from "../pr-delivery/host.ts"
import { installPrDelivery, PrDeliveryStore } from "../pr-delivery/store.ts"
import { TaskRuntime } from "../runtime.ts"
import { IntegrationReviewStore } from "../integration-review/store.ts"
import { releaseTaskPhase } from "../task-phase.ts"

useRuntimeFixtureCleanup()

test("independent PRs verify overlapping scopes and settle the plan after a squash closeout", async () => {
  const f = fixture({
    configureGitIdentity: true,
    independent: true,
    delayed: true,
    allowScopeOverlap: true,
    taskFiles: ["a", "b"].map((name) => ({ name, path: "seed.txt" })),
    checkCommand: "test -s seed.txt",
    combinedCheckCommand: "true",
  })
  const planID = f.receipt.planID
  serveTestGitHubRemote(f.root)
  git(f.root, ["remote", "add", "github", "https://github.com/example/project.git"])
  for (const [index, task] of f.tasks.entries()) {
    const branch = `independent-${index}`
    git(f.root, ["branch", branch, f.base])
    await f.runtime.command(
      {
        requestID: `target-${index}`,
        planID,
        action: "integration-target",
        targetBranch: branch,
        expectedTargetHead: f.base,
        targetBaseBranch: "main",
        targetBaseRevision: f.base,
        targetTaskIDs: [task.id],
        targetRemote: "github",
        landingTaskID: task.id,
        stackPolicy: "independent",
        reason: "Deliver this independent change in its own PR.",
      },
      "owner",
    )
  }

  await runPlan(f)
  await drive(f.runtime, 4)
  const attempts = f.store.attempts(planID)
  expect(attempts).toHaveLength(2)
  expect(new Set(attempts.map((attempt) => attempt.workspace)).size).toBe(2)
  const changes = ["first PR\nbaseline", "baseline\nsecond PR"]
  for (const [index, task] of f.tasks.entries()) {
    const attempt = attempts.find((row) => row.task_id === task.id)!
    expect(attempt.base_commit).toBe(f.base)
    expect(f.sessions.get(attempt.session_id)?.busy).toBe(true)
    writeFileSync(join(attempt.workspace, "seed.txt"), `${changes[index]}\n`)
  }
  for (const attempt of attempts) f.completeWorker(attempt.session_id)
  await drive(f.runtime, 12)
  for (const [index, task] of f.tasks.entries()) {
    const node = f.store.node(planID, task.id)!
    expect(node.state).toBe("accepted")
    expect(git(f.root, ["show", `${node.artifact}:seed.txt`])).toBe(changes[index]!)
  }
  const targets = new CodeReviewIntegrationTargetStore(f.repository)
  const publications = new PublicationStore(f.repository)
  const landings: {
    taskID: string
    targetID: string
    branch: string
    artifact: string
    reviewedHead: string
  }[] = []
  for (const [index, task] of f.tasks.entries()) {
    const targetBranch = `independent-${index}`
    const artifact = f.store.node(planID, task.id)!.artifact!
    let reviewedHead = artifact
    if (index === 1) {
      // The Architect advanced the settled worker workspace before the PR review.
      const attempt = attempts.find((entry) => entry.task_id === task.id)!
      git(attempt.workspace, ["reset", "--hard", artifact])
      writeFileSync(join(attempt.workspace, "review-fix.txt"), "reviewed correction\n")
      git(attempt.workspace, ["add", "review-fix.txt"])
      git(attempt.workspace, ["commit", "-m", "Apply the final review correction"])
      reviewedHead = git(attempt.workspace, ["rev-parse", "HEAD"])
      f.store.atomic((db) =>
        db
          .query(
            "UPDATE runner_attempts SET policy=json_set(policy,'$.commitHandoff',json('true')) WHERE id=?",
          )
          .run(attempt.id),
      )
    }
    git(f.root, ["update-ref", `refs/heads/${targetBranch}`, reviewedHead, f.base])
    const review = await acceptIntegrationReview(f, {
      planID,
      taskID: task.id,
      targetBranch,
      candidate: reviewedHead,
    })
    const result = await f.runtime.command(
      {
        requestID: `land-${index}`,
        planID,
        action: "integrated",
        taskID: task.id,
        artifact,
        targetBranch,
        expectedTargetHead: reviewedHead,
        reason: "Record this task's separate reviewed result.",
      },
      "owner",
    )
    expect(result).toMatchObject({ status: "task-integration-recorded" })
    const target = targets.targetByBranch(targetBranch)!.target
    landings.push({
      taskID: task.id,
      targetID: target.id,
      branch: targetBranch,
      artifact,
      reviewedHead,
    })
    expect(publications.read(f.root, target.id)).toMatchObject({
      targetID: target.id,
      reviewedCommit: review.finalCommit,
      state: "queued",
    })
  }
  expect(git(f.root, ["rev-parse", "HEAD"])).toBe(f.base)
  const planArtifact = f.store.plan(planID)!.artifact!
  const firstMerge = mergeCommit(f.root, f.base, landings[0]!.artifact)
  const reviewedCombined = await combineArtifacts(f.root, planArtifact, [landings[1]!.reviewedHead])
  const secondMerge = commitChild(f.root, firstMerge, "Squash second PR", reviewedCombined)
  git(f.root, ["update-ref", "refs/heads/main", secondMerge])
  expect(git(f.root, ["log", "--format=%H", "main"]).split("\n")).not.toContain(planArtifact)
  // Keep the plan's regular checkout behind the remote destination during settlement.
  git(f.root, ["switch", "--detach", f.base])
  await f.runtime.stop()
  f.store.releaseLease(f.runtime.owner)
  installPrDelivery(f.repository)
  const pullRequest = (index: number) => ({
    id: `PR_${index + 1}`,
    number: index + 1,
    url: `https://github.com/example/project/pull/${index + 1}`,
    title: "Independent landing",
  })
  for (const [index, landing] of landings.entries())
    f.repository.atomic((db) => targets.bindPullRequestIn(db, landing.targetID, pullRequest(index)))
  let now = Date.now()
  const startRuntime = () =>
    new TaskRuntime(f.store, f.host, "project", undefined, {
      now: () => now,
      prDeliveryHost: {
        observePullRequest: async ({ pullRequestNumber }) => {
          const index = pullRequestNumber - 1
          const landing = landings[index]!
          const pr = pullRequest(index)
          const merge = [firstMerge, secondMerge][index]!
          return {
            repository: "github.com/example/project",
            pullRequestID: pr.id,
            pullRequestNumber,
            pullRequestURL: pr.url,
            branch: landing.branch,
            head: landing.reviewedHead,
            base: "main",
            baseRevision: f.base,
            defaultBranch: "main",
            state: "MERGED",
            draft: false,
            mergedAt: "2026-12-05T12:00:00Z",
            mergeCommit: merge,
            containment: {
              status: "checked",
              contained: true,
              compareStatus: "ahead",
              aheadBy: 1,
              behindBy: 0,
              mergeCommit: merge,
              defaultBranch: "main",
              destinationBranch: "main",
            },
            stackStatus: "standalone",
            authoritative: true,
          }
        },
      },
    })
  let runtime = startRuntime()
  try {
    for (const [index, landing] of landings.entries()) {
      expect((await runtime.reconcileTaskPR(landing.targetID)).state).toBe("merged")
      await drive(runtime, 2)
      expect(f.store.plan(planID)?.state).toBe("accepted")
      const closeout = {
        requestID: `land-merged-${index}`,
        action: "integrated" as const,
        planID,
        taskID: landing.taskID,
        artifact: landing.artifact,
        targetBranch: landing.branch,
        expectedTargetHead: landing.reviewedHead,
        reason: "Record the verified merge of this reviewed task.",
      }
      if (index === 1) {
        const branchRef = `refs/heads/${landing.branch}`
        const advanced = commitChild(f.root, landing.reviewedHead, "Unreviewed head after squash")
        git(f.root, ["update-ref", branchRef, advanced])
        await expect(
          runtime.command(
            { ...closeout, requestID: "closeout-advanced-head", expectedTargetHead: advanced },
            "owner",
          ),
        ).rejects.toThrow("The integration target head is not contained in the verified PR merge")
        git(f.root, ["update-ref", branchRef, landing.reviewedHead])
        expect(planClosedByTaskDeliveries(f.store, f.store.plan(planID)!)).toBe(false)
      }
      expect(await runtime.command(closeout, "owner")).toMatchObject({
        status: "task-integration-recorded",
      })
    }
    await runtime.stop()
    f.store.releaseLease(runtime.owner)
    const dirty = join(attempts[0]!.workspace, "unreviewed.txt")
    writeFileSync(dirty, "A later unreviewed edit")
    runtime = startRuntime()
    await drive(runtime, 8)
    expect(f.store.plan(planID)).toMatchObject({
      state: "cleanup-blocked",
      reason: expect.stringContaining("dirty"),
    })
    expect(existsSync(dirty)).toBe(true)
    rmSync(dirty)
    now += 61_000
    await drive(runtime, 4)
    expect(f.store.plan(planID)).toMatchObject({ state: "integrated", reason: null })
    expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toMatchObject({
      artifact: planArtifact,
      taskDeliveries: landings.map(({ taskID, targetID }, index) => ({
        taskID,
        targetID,
        mergeCommit: [firstMerge, secondMerge][index],
      })),
    })
    expect(await f.host.worktrees()).toEqual([f.root])
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(f.base)
    expect(
      await runtime["dispatchModule"].integratedPrerequisiteBaseline([planID], firstMerge),
    ).toBeUndefined()
    // Both reviewed sources are present here, but the concrete squash landing is not.
    expect(
      await runtime["dispatchModule"].integratedPrerequisiteBaseline([planID], reviewedCombined),
    ).toBe(reviewedCombined)
    expect(
      await runtime["dispatchModule"].integratedPrerequisiteBaseline([planID], secondMerge),
    ).toBe(secondMerge)
  } finally {
    await runtime.stop()
  }
})

function observePublicationState(
  repository: ReturnType<typeof fixture>["repository"],
  projectDirectory: string,
  targetID: string,
  state: "queued" | "published" | "settled",
) {
  const observed = Promise.withResolvers<void>()
  const unsubscribe = databaseChanges.subscribeTables(repository.path, (tables) => {
    if (!tables.has("runner_publications")) return
    const row = new PublicationStore(repository).read(projectDirectory, targetID)
    if (state === "settled" ? row?.state !== "publishing" : row?.state === state) observed.resolve()
  })
  return { done: observed.promise, unsubscribe }
}

function commitChild(root: string, parent: string, message: string, treeSource = parent) {
  const tree = git(root, ["rev-parse", `${treeSource}^{tree}`])
  return git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    message,
  ])
}

function commitFixtureFile(root: string, parent: string, path: string, content: string) {
  git(root, ["checkout", "--detach", parent])
  writeFileSync(join(root, path), content)
  git(root, ["add", path])
  const commit = git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    git(root, ["write-tree"]),
    "-p",
    parent,
    "-m",
    `Edit ${path} for the merge fixture`,
  ])
  git(root, ["reset", "--hard", commit])
  git(root, ["checkout", "main"])
  return commit
}

function mergeCommit(root: string, base: string, head: string, treeSource = head) {
  const tree = git(root, ["rev-parse", `${treeSource}^{tree}`])
  return git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    "Merge reviewed PR into main",
  ])
}

function squashCommit(root: string, base: string, reviewed: string, sources: string[]) {
  const tree = git(root, ["rev-parse", `${reviewed}^{tree}`])
  const squash = git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-p",
    base,
    "-m",
    "Squash reviewed PR into main",
  ])
  expect(git(root, ["rev-list", "--parents", "-n", "1", squash])).toBe(`${squash} ${base}`)
  expect(git(root, ["rev-parse", `${squash}^{tree}`])).toBe(tree)
  const ancestors = git(root, ["rev-list", squash]).split("\n")
  for (const source of [reviewed, ...sources]) expect(ancestors).not.toContain(source)
  return squash
}

async function runPublicationScenario(
  taskScoped: boolean,
  settleMergedPlan = false,
  memberOnlyCloseout = false,
  cancelDuringInspection = false,
) {
  let now = Date.now()
  let schedulerWakes = 0
  let baseRevision = ""
  let advancedBase: string | undefined
  let remoteHead: string | undefined
  let pullRequest: Record<string, unknown> | undefined
  let createCount = 0
  let pushCount = 0
  let createSeen = false
  let lostPullRequestRead = true
  const inspectionStarted = Promise.withResolvers<void>()
  const releaseInspection = Promise.withResolvers<void>()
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
    if (executable === "git" && args[0] === "merge-base")
      return { code: advancedBase && args[2] === advancedBase ? 1 : 0, stdout: "", stderr: "" }
    if (executable === "git" && args[0] === "ls-remote") {
      const branch = args.at(-1)?.replace("refs/heads/", "")
      const head = branch === "main" ? (advancedBase ?? baseRevision) : remoteHead
      return { code: 0, stdout: head ? `${head} refs/heads/${branch}` : "", stderr: "" }
    }
    if (executable === "git" && args[0] === "push") {
      const refspec = args.at(-1)!
      remoteHead = refspec.split(":", 1)[0]
      pushCount++
      return { code: 0, stdout: "", stderr: "" }
    }
    if (executable === "gh" && args[0] === "pr" && args[1] === "list") {
      if (cancelDuringInspection) {
        inspectionStarted.resolve()
        await releaseInspection.promise
      }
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
  const wholePlanCloseout = settleMergedPlan && !taskScoped
  const f = fixture({
    configureGitIdentity: true,
    delayed: true,
    commit: true,
    independent: wholePlanCloseout,
    now: () => now,
    publicationHost,
    wakeScheduler: () => schedulerWakes++,
    taskFiles: (wholePlanCloseout ? ["a", "b"] : ["a"]).map((name) => ({
      name,
      path: `${name}.txt`,
    })),
  })
  baseRevision = f.base
  serveTestGitHubRemote(f.root)
  publicationDelegate.publish = githubPublicationHost(f.repository, command).publish
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 4)
  const attempts = f.store.attempts(planID)
  expect(attempts).toHaveLength(f.tasks.length)
  const attempt = attempts[0]!
  for (const source of attempts) f.completeWorker(source.session_id)
  await drive(f.runtime, 12)
  const plan = f.store.plan(planID)!
  expect(plan.state).toBe("accepted")
  const artifact = plan.artifact!
  const acceptedArtifacts = f.tasks.map(({ id: taskID }) => ({
    planID,
    taskID,
    artifact: f.store.node(planID, taskID)!.artifact!,
  }))
  const branch = "feature/plan-publication"
  git(f.root, ["remote", "add", "github", "https://github.com/example/project.git"])
  let ownerPlanID: typeof planID | undefined
  let ownerTaskID: (typeof f.tasks)[number]["id"] | undefined
  let ownerArtifact: string | undefined
  const editSeed = (parent: string) =>
    commitFixtureFile(f.root, parent, "seed.txt", "destination edit\n")
  const squashParent = wholePlanCloseout ? editSeed(f.base) : f.base
  const squashOmittingRestoration = wholePlanCloseout
    ? squashCommit(f.root, squashParent, editSeed(artifact), [artifact])
    : undefined
  if (memberOnlyCloseout) {
    const ownerTask = f.createTask("owner", "owner.txt")
    ownerTaskID = ownerTask.id
    const ownerReceipt = f.store.submit(
      { ...f.inputFor([ownerTask]), requestID: "owner-plan-request" },
      "owner",
    )
    ownerPlanID = ownerReceipt.planID
    await runPlan(f, ownerPlanID, "run-owner-plan")
    await drive(f.runtime, 3)
    const ownerAttempt = f.store.attempts(ownerPlanID)[0]!
    f.completeWorker(ownerAttempt.session_id)
    await drive(f.runtime, 8)
    const ownerPlan = f.store.plan(ownerPlanID)!
    expect(ownerPlan.state).toBe("accepted")
    ownerArtifact = ownerPlan.artifact!
    git(f.root, ["checkout", "-B", branch, ownerArtifact])
    git(f.root, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "merge",
      "--no-ff",
      "--no-edit",
      artifact,
    ])
  } else {
    // The reviewed branch incorporates the destination edit, then restores seed.txt.
    const head = wholePlanCloseout
      ? mergeCommit(f.root, artifact, squashParent, artifact)
      : artifact
    git(f.root, ["branch", branch, head])
  }
  const initialTargetHead = git(f.root, ["rev-parse", `refs/heads/${branch}`])
  const taskCloseout = taskScoped || memberOnlyCloseout
  const legacyPlanReviewHead =
    settleMergedPlan && !taskCloseout
      ? commitChild(f.root, initialTargetHead, "Legacy plan Auditor review")
      : undefined
  if (legacyPlanReviewHead)
    git(f.root, ["update-ref", `refs/heads/${branch}`, legacyPlanReviewHead])
  const legacyPlanReview = legacyPlanReviewHead
    ? await acceptIntegrationReview(f, {
        planID,
        targetBranch: branch,
        candidate: legacyPlanReviewHead,
      })
    : undefined
  if (legacyPlanReviewHead) {
    expect(legacyPlanReview?.targetID).toBeNull()
    expect(legacyPlanReview?.finalCommit).toBe(legacyPlanReviewHead)
    f.store.atomic((db) => releaseTaskPhase(db, legacyPlanReview!.id))
  }
  const reviewedHead = legacyPlanReviewHead
    ? commitChild(f.root, legacyPlanReviewHead, "Target-owner review")
    : initialTargetHead
  if (legacyPlanReviewHead) git(f.root, ["update-ref", `refs/heads/${branch}`, reviewedHead])
  const publishFromPlan = !taskCloseout && !settleMergedPlan
  if (publishFromPlan) git(f.root, ["update-ref", `refs/heads/${branch}`, f.base])
  const targetTaskIDs = [...(ownerTaskID ? [ownerTaskID] : []), ...f.tasks.map(({ id }) => id)]
  const landingTaskID = ownerTaskID ?? f.tasks[0]!.id
  await f.runtime.command(
    {
      requestID: "enroll-plan-publication",
      planID: ownerPlanID ?? planID,
      action: "integration-target",
      targetBranch: branch,
      expectedTargetHead: publishFromPlan ? f.base : reviewedHead,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs,
      targetRemote: "github",
      landingTaskID,
      reason: "Bind the plan landing to its PR owner.",
    },
    "owner",
  )
  const target = new CodeReviewIntegrationTargetStore(f.repository).targetByBranch(branch)!
  if (publishFromPlan) git(f.root, ["update-ref", `refs/heads/${branch}`, reviewedHead])
  const taskReview =
    (settleMergedPlan || memberOnlyCloseout) && taskCloseout
      ? await acceptIntegrationReview(f, {
          planID,
          taskID: f.tasks[0]!.id,
          ...(memberOnlyCloseout ? { taskIDs: targetTaskIDs } : {}),
          targetBranch: branch,
          candidate: reviewedHead,
        })
      : undefined
  if (taskReview) {
    expect(taskReview.scope).toBe("task")
    expect(taskReview.finalCommit).toBe(reviewedHead)
    expect(taskReview.taskIDs.toSorted()).toEqual(targetTaskIDs.toSorted())
    expect(taskReview.state).toBe("reported")
  }
  if (settleMergedPlan || memberOnlyCloseout) {
    const targetStore = new CodeReviewIntegrationTargetStore(f.repository)
    f.repository.atomic((db) =>
      targetStore.bindPullRequestIn(db, target.target.id, {
        id: "PR_publication_1",
        number: 1,
        url: "https://github.com/example/project/pull/1",
        title: "PROJ-1 · Implement a",
      }),
    )
    await f.runtime.stop()
    f.store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
    installPrDelivery(f.repository)
    let mergedHead = "f".repeat(40)
    let mergeContained = true
    let mergeDestination = "main"
    let observedPR = "PR_publication_1"
    const squashReviewedHead = () =>
      squashCommit(f.root, squashParent, reviewedHead, [
        artifact,
        ...acceptedArtifacts.map((source) => source.artifact),
      ])
    let mergedCommit = wholePlanCloseout
      ? squashReviewedHead()
      : mergeCommit(f.root, baseRevision, memberOnlyCloseout ? ownerArtifact! : reviewedHead)
    git(f.root, ["update-ref", "refs/heads/main", mergedCommit])
    const prDeliveryHost: PrDeliveryHost = {
      observePullRequest: async () => ({
        repository: "github.com/example/project",
        pullRequestID: observedPR,
        pullRequestNumber: 1,
        pullRequestURL: "https://github.com/example/project/pull/1",
        branch,
        head: mergedHead,
        base: "main",
        baseRevision,
        defaultBranch: "main",
        state: "MERGED",
        draft: false,
        mergedAt: "2026-12-05T12:00:00Z",
        mergeCommit: mergedCommit,
        containment: {
          status: "checked",
          contained: mergeContained,
          compareStatus: "identical",
          aheadBy: 0,
          behindBy: 0,
          mergeCommit: mergedCommit,
          defaultBranch: "main",
          destinationBranch: mergeDestination,
        },
        stackStatus: "standalone",
        authoritative: true,
      }),
    }
    const startSettlement = () =>
      new TaskRuntime(f.store, f.host, "project", undefined, { prDeliveryHost, now: () => now })
    let settlement = startSettlement()
    const replaceArchitect = !taskCloseout
    let architect = "owner"
    try {
      const mergeOutcomes = () =>
        f.store.read((db) =>
          db
            .query<{ session_id: string; resume: number; payload: string }, []>(
              "SELECT session_id,resume,payload FROM runner_outbox WHERE json_extract(payload,'$.status')='pr-merged'",
            )
            .all(),
        )
      const landing = {
        planID,
        ...(taskCloseout ? { taskID: f.tasks[0]!.id } : {}),
        action: "integrated" as const,
        artifact,
        targetBranch: branch,
        expectedTargetHead: reviewedHead,
        reason: "Settle the reviewed plan after its exact PR merge.",
      }
      const expectNoIntegrationRecorded = () => {
        expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toBeUndefined()
        if (taskCloseout)
          expect(
            f.store.latestTransition(planID, f.tasks[0]!.id, "TASK_INTEGRATION_RECORDED"),
          ).toBeUndefined()
      }
      await expect(
        settlement.command({ ...landing, requestID: "settle-mismatched-merged-plan" }, "owner"),
      ).rejects.toThrow("already merged")
      expect(f.store.plan(planID)?.state).toBe("accepted")
      expectNoIntegrationRecorded()

      mergedHead = reviewedHead
      mergeContained = false
      await expect(
        settlement.command({ ...landing, requestID: "settle-unverified-merged-plan" }, "owner"),
      ).rejects.toThrow("already merged")
      expect(f.store.plan(planID)?.state).toBe("accepted")
      expectNoIntegrationRecorded()

      mergeContained = true
      observedPR = "PR_foreign"
      expect((await settlement.reconcileTaskPR(target.target.id)).state).not.toBe("merged")
      await expect(
        settlement.command({ ...landing, requestID: "settle-foreign-merged-pr" }, "owner"),
      ).rejects.toThrow("already merged")
      expectNoIntegrationRecorded()
      observedPR = "PR_publication_1"
      mergeDestination = "feature/untrusted-destination"
      expect((await settlement.reconcileTaskPR(target.target.id)).state).not.toBe("merged")
      await expect(
        settlement.command({ ...landing, requestID: "settle-wrong-destination-merge" }, "owner"),
      ).rejects.toThrow("already merged")
      expect(f.store.plan(planID)?.state).toBe("accepted")
      expectNoIntegrationRecorded()

      expect(mergeOutcomes()).toHaveLength(0)
      if (replaceArchitect) f.store.setArchitectContact("paused", "Hold the pending closeout")
      mergeDestination = "main"
      const deliveries = new PrDeliveryStore(f.repository)
      now = deliveries.read(f.root, target.target.id)!.nextWakeAt!
      await drive(settlement, 4)
      const verifiedDelivery = deliveries.read(f.root, target.target.id)!
      expect(verifiedDelivery.state).toBe("merged")
      const readLandingDuty = () =>
        f.store.read((db) =>
          taskHandoff(db, {
            projectDirectory: f.root,
            taskID: landingTaskID,
            planID: ownerPlanID ?? planID,
          }),
        )?.nextDuty
      if (!taskCloseout)
        expect(readLandingDuty()).toMatchObject({ role: "architect", action: "recordIntegration" })
      await settlement.reconcileTaskPR(target.target.id)
      expect(mergeOutcomes()).toHaveLength(1)
      expect(mergeOutcomes()[0]).toMatchObject({ session_id: "owner", resume: 1 })
      expect(JSON.parse(mergeOutcomes()[0]!.payload)).toMatchObject({
        taskID: landingTaskID,
        mergeCommit: mergedCommit,
        targetBranch: "main",
      })
      const closeoutNotices = () =>
        f.notifications.filter(
          (notice) => notice.resume && notice.text.includes("[lz-notice kind=pr-merged"),
        )
      if (replaceArchitect) {
        expect(closeoutNotices()).toHaveLength(0)
        await settlement.stop()
        f.store.releaseLease(settlement.owner)
        f.sessions.get("owner")!.archived = true
        f.store.setArchitectContact("enabled", "")
        settlement = startSettlement()
      }
      await drive(settlement, 4)
      if (replaceArchitect) {
        architect = f.store.plan(planID)!.owner
        expect(architect).not.toBe("owner")
      }
      expect(closeoutNotices()).toEqual([expect.objectContaining({ sessionID: architect })])
      const integrated = await registeredPlanCommand(settlement, architect)
      if (squashOmittingRestoration) {
        const fullSquash = mergedCommit
        mergedCommit = squashOmittingRestoration
        git(f.root, ["update-ref", "refs/heads/main", mergedCommit])
        expect((await settlement.reconcileTaskPR(target.target.id)).state).toBe("merged")
        await expect(
          integrated.execute({ ...landing, requestID: "settle-squash-with-omitted-restoration" }),
        ).rejects.toThrow("does not contain this plan's current accepted artifacts")
        expectNoIntegrationRecorded()
        mergedCommit = fullSquash
        git(f.root, ["update-ref", "refs/heads/main", mergedCommit])
        expect((await settlement.reconcileTaskPR(target.target.id)).state).toBe("merged")
      }
      if (wholePlanCloseout) {
        const advanced = commitChild(f.root, reviewedHead, "Unreviewed target advance")
        git(f.root, ["update-ref", `refs/heads/${branch}`, advanced])
        await expect(
          integrated.execute({
            ...landing,
            expectedTargetHead: advanced,
            requestID: "settle-squash-with-advanced-target",
          }),
        ).rejects.toThrow("target head is not contained in the verified PR merge")
        expectNoIntegrationRecorded()
        git(f.root, ["update-ref", `refs/heads/${branch}`, reviewedHead])
      }
      if (memberOnlyCloseout) {
        await expect(
          integrated.execute({ ...landing, requestID: "settle-uncontained-member-artifact" }),
        ).rejects.toThrow("does not contain these tasks' current accepted artifacts")
        expect(f.store.plan(planID)?.state).toBe("accepted")
        expectNoIntegrationRecorded()
        expect(planClosedByTaskDeliveries(f.store, f.store.plan(planID)!)).toBe(false)
        mergedCommit = squashReviewedHead()
        git(f.root, ["update-ref", "refs/heads/main", mergedCommit])
        expect((await settlement.reconcileTaskPR(target.target.id)).state).toBe("merged")
      }
      expect(planClosedByTaskDeliveries(f.store, f.store.plan(planID)!)).toBe(false)
      const closeout = { ...landing, requestID: "settle-exact-merged-plan" }
      const result = await integrated.execute(closeout)
      if (typeof result.content !== "string") throw new Error("Expected command JSON")
      const settled = JSON.parse(result.content)
      expect(settled).toMatchObject({
        status: taskCloseout ? "task-integration-recorded" : "cleanup-requested",
      })
      if (taskCloseout) {
        expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toBeUndefined()
        expect(
          f.store.latestTransition(planID, f.tasks[0]!.id, "TASK_INTEGRATION_RECORDED"),
        ).toMatchObject({
          mergedDelivery: {
            scope: "task",
            targetID: target.target.id,
            taskID: landingTaskID,
            pullRequestID: "PR_publication_1",
            pullRequestNumber: 1,
            reviewedCommit: reviewedHead,
            mergeCommit: mergedCommit,
            destinationBranch: "main",
            acceptedArtifacts,
          },
        })
      } else {
        expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toMatchObject({
          ...(legacyPlanReview
            ? {
                mergedCloseoutReview: {
                  reviewID: legacyPlanReview.id,
                  finalCommit: legacyPlanReview.finalCommit,
                },
              }
            : {}),
          mergedDelivery: {
            scope: "plan",
            targetID: target.target.id,
            taskID: landingTaskID,
            pullRequestID: "PR_publication_1",
            pullRequestNumber: 1,
            reviewedCommit: reviewedHead,
            mergeCommit: mergedCommit,
            destinationBranch: "main",
            planArtifact: artifact,
            acceptedArtifacts,
          },
        })
      }
      if (legacyPlanReview)
        expect(new IntegrationReviewStore(f.repository).get(legacyPlanReview.id)?.state).toBe(
          "landed",
        )
      if (taskReview)
        expect(new IntegrationReviewStore(f.repository).get(taskReview.id)?.state).toBe("landed")
      expect(new PublicationStore(f.repository).read(f.root, target.target.id)).toBeUndefined()
      expect(pushCount).toBe(0)
      expect(createCount).toBe(0)
      if (taskCloseout) {
        const recoveryNotices = () =>
          f.store.read((db) =>
            db
              .query(
                `SELECT id FROM runner_outbox
           WHERE (json_extract(payload,'$.status')='queue-review' AND EXISTS (
             SELECT 1 FROM json_each(payload,'$.waiting') WHERE json_extract(value,'$.planID')=?
           )) OR (json_extract(payload,'$.status')='recovery-bundle' AND EXISTS (
             SELECT 1 FROM json_each(payload,'$.items') WHERE json_extract(value,'$.planID')=?
           )) ORDER BY id`,
              )
              .all(planID, planID),
          )
        // A compatible receipt identifies the task's PR; merge facts come from current delivery.
        const setReceiptScope = (scope: "task" | "plan") =>
          f.store.atomic((db) =>
            db
              .query(
                `UPDATE runner_transitions SET payload=json_set(
                   json_remove(payload,'$.mergedDelivery.reviewedCommit','$.mergedDelivery.mergeCommit',
                               '$.mergedDelivery.destinationBranch'),
                   '$.mergedDelivery.scope',?
                 )
                 WHERE plan_id=? AND task_id=? AND event='TASK_INTEGRATION_RECORDED'`,
              )
              .run(scope, planID, f.tasks[0]!.id),
          )
        if (!memberOnlyCloseout) {
          setReceiptScope("plan")
          expect(planClosedByTaskDeliveries(f.store, f.store.plan(planID)!)).toBe(false)
          const previousNotices = recoveryNotices()
          now += RECOVERY_STALE_MS + 1
          await drive(settlement, 4)
          expect(f.store.plan(planID)?.state).toBe("accepted")
          expect(recoveryNotices().length).toBeGreaterThan(previousNotices.length)
          setReceiptScope("task")
        }
        expect(planClosedByTaskDeliveries(f.store, f.store.plan(planID)!)).toBe(true)
        const version = f.store.plan(planID)!.version
        const replay = await settlement.command(
          { ...landing, requestID: "repeat-merged-task-closeout" },
          "owner",
        )
        expect(replay).toMatchObject({ version })
        const previousNotices = recoveryNotices()
        now += RECOVERY_STALE_MS + 1
        await drive(settlement, 4)
        expect(recoveryNotices()).toEqual(previousNotices)
        expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toMatchObject({
          artifact,
          taskDeliveries: [
            { taskID: f.tasks[0]!.id, targetID: target.target.id, mergeCommit: mergedCommit },
          ],
        })
      }
      await drive(settlement, 8)
      expect(f.store.plan(planID)).toMatchObject({ state: "integrated", reason: null })
      if (taskCloseout) {
        const worktrees = await f.host.worktrees()
        expect(worktrees).not.toContain(attempt.workspace)
        if (!memberOnlyCloseout) expect(worktrees).toEqual([f.root])
        await settlement.reconcileTaskPR(target.target.id)
        expect(await settlement.command(closeout, architect)).toEqual(settled)
        await drive(settlement, 4)
        expect(mergeOutcomes()).toHaveLength(1)
        expect(
          f.store.read((db) =>
            db
              .query(
                "SELECT id FROM runner_transitions WHERE plan_id=? AND event='INTEGRATION_RECORDED'",
              )
              .all(planID),
          ),
        ).toHaveLength(1)
        expect(
          f.store.read((db) =>
            db
              .query(
                "SELECT id FROM runner_outbox WHERE plan_id=? AND json_extract(payload,'$.status')='integrated'",
              )
              .all(planID),
          ),
        ).toHaveLength(1)
      } else {
        expect(readLandingDuty()).toMatchObject({ role: "runtime", action: "delivered" })
        expect(await f.host.worktrees()).toEqual([f.root])
      }
      if (ownerPlanID) {
        expect(f.store.plan(ownerPlanID)?.state).toBe("accepted")
        expect(
          f.store.latestTransition(ownerPlanID, ownerTaskID!, "TASK_INTEGRATION_RECORDED"),
        ).toBeUndefined()
        const ownerWorkspace = f.store.attempts(ownerPlanID)[0]!.workspace
        expect(await f.host.worktrees()).toContain(ownerWorkspace)
      }
    } finally {
      await settlement.stop()
    }
    return
  }
  const review = await acceptIntegrationReview(f, {
    planID,
    targetBranch: branch,
    ...(taskScoped ? { taskID: f.tasks[0]!.id } : {}),
  })
  if (!review.finalCommit) throw new Error("Fixture review did not record a final commit")
  const landingHead = publishFromPlan
    ? commitChild(f.root, review.finalCommit, "Checkout advanced after the audit")
    : artifact
  if (publishFromPlan) git(f.root, ["update-ref", `refs/heads/${branch}`, landingHead])
  const wakesBeforeLanding = schedulerWakes
  const result = await f.runtime.command(
    {
      requestID: "land-plan-publication",
      planID,
      action: "integrated",
      ...(taskScoped ? { taskID: f.tasks[0]!.id } : {}),
      artifact,
      targetBranch: branch,
      expectedTargetHead: landingHead,
      reason: "Record the reviewed plan landing.",
    },
    "owner",
  )
  expect(result).toMatchObject({
    status: taskScoped ? "task-integration-recorded" : "publication-requested",
  })
  expect(schedulerWakes).toBe(wakesBeforeLanding + 1)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  expect(f.store.latestTransition(planID, null, "INTEGRATION_RECORDED")).toBeUndefined()
  expect(new PublicationStore(f.repository).read(f.root, target.target.id)).toMatchObject({
    targetID: target.target.id,
    state: "queued",
    reviewedCommit: review.finalCommit,
    nextAttemptAt: now,
  })

  now = Date.now()
  await f.runtime.stop()
  if (cancelDuringInspection) {
    const started = reopenRuntime(f)
    const settled = observePublicationState(
      started.store.repository,
      f.root,
      target.target.id,
      "settled",
    )
    releaseCreate.resolve()
    try {
      await started.runtime.tick()
      await inspectionStarted.promise
      expect(
        await started.runtime.command(
          { requestID: "cancel-pending-publication", action: "cancel", planID },
          "owner",
        ),
      ).toMatchObject({ status: "cancelling" })
      releaseInspection.resolve()
      await settled.done
      expect(pushCount).toBe(0)
      expect(createCount).toBe(0)
      expect(
        new PublicationStore(started.store.repository).read(f.root, target.target.id),
      ).toBeUndefined()
    } finally {
      releaseInspection.resolve()
      settled.unsubscribe()
      await started.runtime.stop()
    }
    return
  }
  const publicationAttempts = taskScoped ? 3 : 1
  if (taskScoped) {
    advancedBase = commitChild(f.root, baseRevision, "Advance the target base before publication")
    const blocked = reopenRuntime(f)
    const retryScheduled = observePublicationState(
      blocked.store.repository,
      f.root,
      target.target.id,
      "queued",
    )
    try {
      await blocked.runtime.tick()
      await retryScheduled.done
      const handoff = blocked.store.read((db) =>
        taskHandoff(db, { projectDirectory: f.root, taskID: f.tasks[0]!.id, planID }),
      )
      expect(handoff?.target?.publication).toMatchObject({
        state: "queued",
        reviewedCommit: review.finalCommit,
        reason: `Refresh the target base and re-review the combined candidate. Current main: ${advancedBase}`,
        nextAttemptAt: now + 3_600_000,
      })
      expect(git(f.root, ["rev-parse", review.finalCommit])).toBe(review.finalCommit)
      expect(pushCount).toBe(0)
      expect(createCount).toBe(0)
    } finally {
      retryScheduled.unsubscribe()
      await blocked.runtime.stop()
    }
    const notice = blocked.store.read((db) =>
      db
        .query<{ payload: string }, [string]>(
          "SELECT payload FROM runner_outbox WHERE plan_id=? AND json_extract(payload,'$.status')='publication-refresh'",
        )
        .get(planID),
    )
    expect(notice).toBeDefined()
    const { candidate, baseHead } = JSON.parse(notice!.payload)
    expect(baseHead).toBe(advancedBase)
    expect(git(f.root, ["show", "-s", "--format=%P", candidate])).toBe(
      `${review.finalCommit} ${advancedBase}`,
    )
    // Simulate a crash after saving the retry but before committing its architect notice.
    f.repository.atomic((db) =>
      db
        .query(
          "DELETE FROM runner_outbox WHERE plan_id=? AND json_extract(payload,'$.status')='publication-refresh'",
        )
        .run(planID),
    )
    now += 3_600_000
    const recovered = reopenRuntime(f)
    const recoveredRetry = observePublicationState(
      recovered.store.repository,
      f.root,
      target.target.id,
      "queued",
    )
    try {
      await recovered.runtime.tick()
      await recoveredRetry.done
    } finally {
      recoveredRetry.unsubscribe()
      await recovered.runtime.stop()
    }
    expect(
      recovered.store.read((db) =>
        db
          .query<{ total: number }, [string]>(
            "SELECT count(*) AS total FROM runner_outbox WHERE plan_id=? AND json_extract(payload,'$.status')='publication-refresh'",
          )
          .get(planID),
      )?.total,
    ).toBe(1)
    expect(pushCount).toBe(0)
    // The mocked GitHub comparison is valid again before the next scheduled attempt.
    advancedBase = undefined
    now += 3_600_000
  }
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
    attempts: publicationAttempts,
  })
  await reopened.runtime.stop()

  now = queued!.nextAttemptAt!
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
  if (publishFromPlan) {
    installPrDelivery(retry.store.repository)
    const watcher = new TaskRuntime(retry.store, f.host, "project", undefined, {
      prDeliveryHost: {
        observePullRequest: async () => ({
          repository: "github.com/example/project",
          pullRequestID: "PR_publication_1",
          pullRequestNumber: 1,
          pullRequestURL: "https://github.com/example/project/pull/1",
          branch,
          head: remoteHead!,
          base: "main",
          baseRevision: f.base,
          defaultBranch: "main",
          state: "OPEN",
          mergedAt: null,
          draft: true,
          stackStatus: "standalone",
          authoritative: true,
        }),
      },
    })
    try {
      expect(await watcher.reconcileTaskPR(target.target.id)).toMatchObject({
        state: "standalone",
        reviewedHead: review.finalCommit,
        currentHead: review.finalCommit,
      })
    } finally {
      await watcher.stop()
    }
  }
}

test("enrolled whole-plan and task-scoped landings publish once across restart", async () => {
  await runPublicationScenario(false)
  await runPublicationScenario(true)
})

test("settles a reviewed plan after its exact verified PR merge without republishing", async () => {
  await runPublicationScenario(false, true)
  await runPublicationScenario(true, true)
})

test("settles only a reviewed merged-PR member whose artifact is contained", async () => {
  await runPublicationScenario(false, false, true)
})

test("cancelling an accepted plan during GitHub readback retires publication before any write", async () => {
  await runPublicationScenario(false, false, false, true)
})
