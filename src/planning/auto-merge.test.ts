import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../storage.ts"
import { installPrDelivery, PrDeliveryStore } from "../runner/pr-delivery/store.ts"
import type { PrDeliveryObservation } from "../runner/pr-delivery/store.ts"
import type { GithubReviewFacts } from "../runner/pr-delivery/github-review.ts"
import { taskHandoff } from "../runner/task-handoff.ts"
import { nextDuty } from "../runner/task-handoff-view.ts"
import { readTaskPrDeliveryIn } from "../code-review/integrations/task-delivery.ts"
import { autoMergeReviewAction } from "./auto-merge.ts"
import { acceptPlan, fixture, useRuntimeFixtureCleanup, drive } from "../runner/runtime.fixture.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { factsFor, head, observation } from "../runner/pr-delivery/review.fixture.ts"
import {
  observeReviewWatchIn,
  readReviewWatchIn,
  deliverDueReviewActions,
} from "../runner/pr-delivery/review-watch.ts"

useRuntimeFixtureCleanup()

test("auto merge submits a standalone PR with its current reviewed head and confirms GitHub state", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-auto-merge-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), "/project")
  installPrDelivery(repository)
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const head = "a".repeat(40)
  repository.atomic((db) => {
    db.exec(`CREATE TABLE code_review_integration_targets(
      project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
      branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
      remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
      review_policy_json TEXT,pull_request_json TEXT,observed_head TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_directory,target_id));
      CREATE TABLE code_review_integration_target_tasks(project_directory TEXT,target_id TEXT,task_id TEXT,ordinal INTEGER);
    `)
    db.query(
      `INSERT INTO code_review_integration_targets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "/project",
      targetID,
      "project",
      "feat/pr",
      "main",
      "b".repeat(40),
      "github",
      "github.com/acme/project",
      taskID,
      "auto",
      "independent",
      null,
      JSON.stringify({
        id: "PR_1",
        number: 1,
        url: "https://github.com/acme/project/pull/1",
        title: null,
      }),
      head,
      1,
      1,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      "/project",
      targetID,
      taskID,
      0,
    )
    db.query(
      "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?)",
    ).run(
      "/project",
      targetID,
      JSON.stringify({
        state: "mergeReady",
        head,
        base: "main",
        baseRevision: "b".repeat(40),
        observedAt: 1,
        openedAt: 1,
        brief: "ready",
        actionID: "action",
        actionKey: "key",
        acknowledged: {},
        items: {},
        reviewers: [],
      }),
    )
  })
  const delivery = new PrDeliveryStore(repository)
  delivery.bind({
    projectDirectory: "/project",
    taskID,
    targetID,
    remote: "github",
    repository: "github.com/acme/project",
    pullRequestID: "PR_1",
    pullRequestNumber: 1,
    pullRequestURL: "https://github.com/acme/project/pull/1",
    branch: "feat/pr",
    baseBranch: "main",
    baseRevision: "b".repeat(40),
    reviewedHead: head,
  })
  delivery.observe("/project", targetID, {
    repository: "github.com/acme/project",
    pullRequestNumber: 1,
    pullRequestURL: "https://github.com/acme/project/pull/1",
    branch: "feat/pr",
    head,
    base: "main",
    baseRevision: "b".repeat(40),
    state: "OPEN",
    draft: false,
    mergedAt: null,
    authoritative: true,
    stackStatus: "standalone" as const,
  })
  const calls: string[][] = []
  let enabled = false
  let allowed = true
  let observedBase = "main"
  let observedBaseRevision = "b".repeat(40)
  const host = {
    observePullRequest: async () => ({
      repository: "github.com/acme/project",
      pullRequestNumber: 1,
      pullRequestURL: "https://github.com/acme/project/pull/1",
      branch: "feat/pr",
      head,
      base: observedBase,
      baseRevision: observedBaseRevision,
      state: enabled ? "OPEN" : ("OPEN" as const),
      draft: false,
      mergedAt: null,
      authoritative: true,
      stackStatus: "standalone" as const,
      review: {
        head,
        authorLogin: null,
        decision: "APPROVED" as const,
        mergeable: "MERGEABLE" as const,
        mergeStateStatus: "CLEAN",
        autoMergeAllowed: allowed,
        autoMergeEnabled: enabled,
        requestedUsers: [],
        requestedBots: [],
        requestedTeams: [],
        reviews: [],
        threads: [],
        comments: [],
        checks: [],
        complete: true,
      },
    }),
  }
  const command = async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    calls.push(args)
    if (args[0] === "api")
      return {
        code: 0,
        stdout: JSON.stringify({
          allow_squash_merge: false,
          allow_merge_commit: true,
          allow_rebase_merge: false,
        }),
        stderr: "",
      }
    // Only a deferred request enables auto-merge; an immediate merge leaves it off.
    if (args.includes("--auto")) enabled = true
    return { code: 0, stdout: "", stderr: "" }
  }
  const controls = {
    call: async () => ({
      status: "unavailable",
      reason: "A standalone PR cannot merge through stack controls.",
    }),
  } as never
  const action = {
    id: "action",
    projectDirectory: "/project",
    targetID,
    taskID,
    head,
    pullRequestNumber: 1,
    pullRequestURL: "https://github.com/acme/project/pull/1",
    kind: "mergeReady" as const,
    brief: "ready",
  }
  repository.atomic((db) => {
    db.query("UPDATE runner_pr_review_watches SET snapshot=? WHERE target_id=?").run(
      JSON.stringify({
        state: "feedback",
        head,
        base: "main",
        baseRevision: "b".repeat(40),
        observedAt: 2,
        openedAt: 1,
        brief: "new feedback",
        actionID: "new-feedback",
        actionKey: "new-feedback",
        acknowledged: {},
        items: { "review/1": "v1" },
        reviewers: [],
      }),
      targetID,
    )
  })
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command,
    }),
  ).toBe("retry")
  expect(calls).toEqual([])
  repository.atomic((db) => {
    db.query("UPDATE runner_pr_review_watches SET snapshot=? WHERE target_id=?").run(
      JSON.stringify({
        state: "mergeReady",
        head,
        base: "main",
        baseRevision: "b".repeat(40),
        observedAt: 3,
        openedAt: 1,
        brief: "ready",
        actionID: "action",
        actionKey: JSON.stringify([head, "b".repeat(40), "mergeReady", null]),
        acknowledged: {},
        items: {},
        reviewers: [],
      }),
      targetID,
    )
  })
  observedBase = "release"
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command,
    }),
  ).toBe("retry")
  expect(calls).toEqual([])
  observedBase = "main"
  observedBaseRevision = "b".repeat(40)
  const changePolicy = (policy: string) =>
    repository.atomic((db) =>
      db
        .query("UPDATE code_review_integration_targets SET merge_policy=? WHERE target_id=?")
        .run(policy, targetID),
    )
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command: async (...args) => {
        changePolicy("manual")
        return command(args[0], args[1], args[2])
      },
    }),
  ).toBe("manual")
  expect(calls.map((args) => args[0])).toEqual(["api"])
  calls.length = 0
  changePolicy("auto")
  const duty = () =>
    nextDuty(
      "available",
      "architect",
      repository.read((db) => readTaskPrDeliveryIn(db, "/project", targetID)),
    )
  expect(duty()).toMatchObject({ role: "architect", action: "mergeReady" })
  const standalone = await host.observePullRequest()
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command: async (directory, executable, args) => {
        if (args[0] === "api") {
          const stacked = delivery.observe("/project", targetID, {
            ...standalone,
            stackStatus: "stacked",
            stack: {
              repository: standalone.repository,
              number: 7,
              trunk: "main",
              members: [
                {
                  number: 1,
                  branch: standalone.branch,
                  head,
                  base: "main",
                  state: "OPEN",
                  mergedAt: null,
                },
              ],
            },
          })
          expect(stacked.state).toBe("stacked")
        }
        return command(directory, executable, args)
      },
    }),
  ).toBe("retry")
  expect(calls.map((args) => args[0])).toEqual(["api"])
  calls.length = 0
  delivery.observe("/project", targetID, standalone)
  await autoMergeReviewAction({
    repository,
    controls,
    directory: "/project",
    action,
    host,
    command,
  })
  expect(calls).toEqual([
    [
      "api",
      "--hostname",
      "github.com",
      "repos/acme/project",
      "--jq",
      "{allow_squash_merge,allow_merge_commit,allow_rebase_merge}",
    ],
    [
      "pr",
      "merge",
      "1",
      "--auto",
      "--match-head-commit",
      head,
      "--merge",
      "--repo",
      "github.com/acme/project",
    ],
  ])
  calls.length = 0
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command,
    }),
  ).toBe("submitted")
  expect(calls).toEqual([])
  calls.length = 0
  enabled = false
  allowed = false
  // GitHub no longer offers deferred auto-merge: the eligible target receives
  // an ordinary immediate merge against the exact reviewed head.
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command,
    }),
  ).toBe("submitted")
  expect(calls).toEqual([
    [
      "api",
      "--hostname",
      "github.com",
      "repos/acme/project",
      "--jq",
      "{allow_squash_merge,allow_merge_commit,allow_rebase_merge}",
    ],
    [
      "pr",
      "merge",
      "1",
      "--match-head-commit",
      head,
      "--merge",
      "--repo",
      "github.com/acme/project",
    ],
  ])
  expect(
    repository.read((db) =>
      db
        .query<{ submission_state: string }, [string, string]>(
          `SELECT submission_state FROM runner_pr_auto_merge_submissions
           WHERE project_directory=? AND target_id=?`,
        )
        .get("/project", targetID),
    ),
  ).toEqual({ submission_state: "submitted" })

  allowed = true
  calls.length = 0
  repository.atomic((db) => {
    db.query(
      "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,due_at) VALUES(?,?,?,?,?)",
    ).run(action.id, "/project", targetID, JSON.stringify(action), 0)
  })
  let now = 0
  let firstReadStarted!: () => void
  let releaseFirstRead!: () => void
  const firstRead = new Promise<void>((resolve) => (firstReadStarted = resolve))
  const blockedRead = new Promise<void>((resolve) => (releaseFirstRead = resolve))
  let blockFirstRead = true
  const leaseHost = {
    observePullRequest: async (_input: unknown, signal?: AbortSignal) => {
      if (blockFirstRead) {
        blockFirstRead = false
        firstReadStarted()
        await blockedRead
      }
      signal?.throwIfAborted()
      return {
        repository: "github.com/acme/project",
        pullRequestNumber: 1,
        pullRequestURL: "https://github.com/acme/project/pull/1",
        branch: "feat/pr",
        head,
        base: "main",
        baseRevision: "b".repeat(40),
        state: "OPEN" as const,
        draft: false,
        mergedAt: null,
        authoritative: true,
        stackStatus: "standalone" as const,
        review: {
          head,
          authorLogin: null,
          decision: "APPROVED" as const,
          mergeable: "MERGEABLE" as const,
          mergeStateStatus: "CLEAN",
          autoMergeAllowed: allowed,
          autoMergeEnabled: enabled,
          requestedUsers: [],
          requestedBots: [],
          requestedTeams: [],
          reviews: [],
          threads: [],
          comments: [],
          checks: [],
          complete: true,
        },
      }
    },
  }
  let notifications = 0
  const abort = new AbortController()
  const dispatch = (owner: string) =>
    deliverDueReviewActions(
      repository,
      () => now,
      owner,
      100,
      abort.signal,
      async () => {
        notifications++
        return "delivered"
      },
      (currentAction, lease) =>
        autoMergeReviewAction({
          repository,
          controls,
          directory: "/project",
          action: currentAction,
          host: leaseHost,
          command,
          lease,
        }),
    )
  const oldOwner = dispatch("old-owner")
  await firstRead
  now = 100
  const replacement = { ...action, id: "replacement-action" }
  repository.atomic((db) => {
    db.query("DELETE FROM runner_pr_review_actions WHERE id=?").run(action.id)
    const current = db
      .query<{ snapshot: string }, [string]>(
        "SELECT snapshot FROM runner_pr_review_watches WHERE target_id=?",
      )
      .get(targetID)!
    const watch = JSON.parse(current.snapshot) as { actionID: string }
    watch.actionID = replacement.id
    db.query("UPDATE runner_pr_review_watches SET snapshot=? WHERE target_id=?").run(
      JSON.stringify(watch),
      targetID,
    )
    db.query(
      "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,due_at) VALUES(?,?,?,?,?)",
    ).run(replacement.id, "/project", targetID, JSON.stringify(replacement), now)
  })
  await dispatch("new-owner")
  releaseFirstRead()
  await oldOwner
  const storedAction = repository.read((db) =>
    db
      .query<{ disposition: string | null; due_at: number | null; attempts: number }, [string]>(
        "SELECT disposition,due_at,attempts FROM runner_pr_review_actions WHERE id=?",
      )
      .get(replacement.id),
  )
  expect(calls.filter((args) => args[0] === "pr")).toHaveLength(1)
  expect(storedAction).toEqual({ disposition: "submitted", due_at: null, attempts: 1 })
  expect(notifications).toBe(0)
  expect(duty()).toMatchObject({ role: "runtime", action: "observePullRequest" })
  repository.close()
  rmSync(root, { recursive: true, force: true })
})

test("feedback actions never enter the auto-merge path", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-auto-feedback-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), "/project")
  const controls = {
    call: async () => {
      throw new Error("merge must not be called")
    },
  } as never
  const result = await autoMergeReviewAction({
    repository,
    controls,
    directory: "/project",
    action: {
      id: "feedback-action",
      projectDirectory: "/project",
      targetID: crypto.randomUUID(),
      taskID: crypto.randomUUID(),
      head: "a".repeat(40),
      pullRequestNumber: 1,
      pullRequestURL: "https://github.com/acme/project/pull/1",
      kind: "feedback",
      brief: "new reviewer feedback",
    },
  })
  expect(result).toBe("manual")
  repository.close()
  rmSync(root, { recursive: true, force: true })
})

test("a public plan cancel during capability discovery prevents this and subsequent automatic merges", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  const taskID = f.tasks[0]!.id,
    planID = f.receipt.planID
  await acceptPlan(f, planID)
  const targets = new CodeReviewIntegrationTargetStore(f.repository)
  installPrDelivery(f.repository)
  const delivery = new PrDeliveryStore(f.repository)
  const revision = head("a"),
    remote = observation(revision, factsFor(revision))
  const { target } = f.repository.atomic((db) =>
    targets.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [taskID],
      landingTaskID: taskID,
      branch: remote.branch,
      baseBranch: remote.base,
      baseRevision: head("b"),
      expectedHead: revision,
      currentHead: revision,
      remote: "github",
      repository: remote.repository,
      mergePolicy: "auto",
      pullRequest: { id: "PR_73", number: 73, url: remote.pullRequestURL!, title: null },
    }),
  )
  delivery.bind({
    projectDirectory: f.root,
    taskID,
    targetID: target.id,
    remote: "github",
    repository: remote.repository,
    pullRequestID: "PR_73",
    pullRequestNumber: 73,
    pullRequestURL: remote.pullRequestURL!,
    branch: remote.branch,
    baseBranch: remote.base,
    baseRevision: head("b"),
    reviewedHead: revision,
  })
  const row = delivery.observe(f.root, target.id, remote)
  const watch = f.repository.atomic((db) => {
    observeReviewWatchIn(db, row, remote.review, undefined, 1)
    observeReviewWatchIn(db, row, remote.review, undefined, 600001)
    return readReviewWatchIn(db, f.root, target.id)!
  })
  expect(watch.state).toBe("mergeReady")
  const handoff = () =>
    f.store.read((db) => taskHandoff(db, { projectDirectory: f.root, taskID, planID }))?.nextDuty
  expect(handoff()).toMatchObject({ role: "architect", action: "mergeReady" })
  // Legacy enrollments can have the PR Watch binding before the target names its landing task.
  f.store.atomic((db) =>
    db
      .query("UPDATE code_review_integration_targets SET landing_task_id=NULL WHERE target_id=?")
      .run(target.id),
  )
  expect(handoff()).toMatchObject({ role: "architect", action: "mergeReady" })
  f.store.atomic((db) =>
    db
      .query("UPDATE code_review_integration_targets SET landing_task_id=? WHERE target_id=?")
      .run(taskID, target.id),
  )
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_pr_review_actions SET disposition='submitted' WHERE id=?")
      .run(watch.actionID),
  )
  expect(handoff()).toMatchObject({ role: "runtime", action: "observePullRequest" })
  f.store.atomic((db) =>
    db.query("UPDATE runner_pr_review_actions SET disposition=NULL WHERE id=?").run(watch.actionID),
  )
  const action = {
    id: watch.actionID!,
    kind: "mergeReady" as const,
    brief: watch.brief,
    taskID,
    targetID: target.id,
    projectDirectory: f.root,
    head: revision,
    pullRequestNumber: 73,
    pullRequestURL: remote.pullRequestURL!,
  }
  const calls: string[] = []
  const attempt = () =>
    autoMergeReviewAction({
      repository: f.repository,
      directory: f.root,
      action,
      host: { observePullRequest: async () => remote },
      controls: { call: async () => ({ status: "unavailable", reason: "Standalone PR" }) } as never,
      command: async (_directory, _executable, args) => {
        calls.push(args[0]!)
        if (args[0] === "api") {
          await f.runtime.command(
            { requestID: "stop-published-plan", planID, action: "cancel" },
            "owner",
          )
          return { code: 0, stdout: JSON.stringify({ allow_merge_commit: true }), stderr: "" }
        }
        return { code: 0, stdout: "", stderr: "" }
      },
    })
  expect(await attempt()).toBe("retry")
  expect(calls).toEqual(["api"])
  expect(f.store.plan(planID)?.state).toBe("cancelling")
  await drive(f.runtime, 3)
  expect(f.store.plan(planID)?.state).toBe("cancelled")
  expect(await attempt()).toBe("retry")
  expect(calls).toEqual(["api"])
})

function standaloneReview(
  revision: string,
  overrides: Partial<GithubReviewFacts> = {},
): GithubReviewFacts {
  return {
    head: revision,
    authorLogin: null,
    decision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeAllowed: true,
    autoMergeEnabled: false,
    requestedUsers: [],
    requestedTeams: [],
    requestedBots: [],
    reviews: [],
    threads: [],
    comments: [],
    checks: [],
    complete: true,
    ...overrides,
  }
}

function standaloneRemote(
  revision: string,
  base: string,
  review?: GithubReviewFacts,
): PrDeliveryObservation {
  return {
    repository: "github.com/acme/project",
    pullRequestNumber: 8,
    pullRequestURL: "https://github.com/acme/project/pull/8",
    branch: "feat/standalone",
    head: revision,
    base: "main",
    baseRevision: base,
    state: "OPEN",
    draft: false,
    mergedAt: null,
    authoritative: true,
    stackStatus: "standalone",
    ...(review && { review }),
  }
}

function landedStandaloneRemote(
  revision: string,
  base: string,
  mergedAt: string,
): PrDeliveryObservation {
  const mergeCommit = "f".repeat(40)
  return {
    repository: "github.com/acme/project",
    pullRequestNumber: 8,
    pullRequestURL: "https://github.com/acme/project/pull/8",
    branch: "feat/standalone",
    head: revision,
    base: "main",
    baseRevision: base,
    state: "MERGED",
    draft: false,
    mergedAt,
    mergeCommit,
    containment: {
      status: "checked",
      contained: true,
      compareStatus: "ahead",
      aheadBy: 1,
      behindBy: 0,
      mergeCommit,
      defaultBranch: "main",
      destinationBranch: "main",
    },
    authoritative: true,
    stackStatus: "standalone",
  }
}

const unavailableControls = {
  call: async () => ({ status: "unavailable", reason: "Standalone PR" }),
} as never

function mergeMethodsCommand(
  calls: string[][],
  result: { code: number; stdout: string; stderr: string } = {
    code: 0,
    stdout: JSON.stringify({
      allow_squash_merge: false,
      allow_merge_commit: true,
      allow_rebase_merge: false,
    }),
    stderr: "",
  },
) {
  return async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    calls.push(args)
    if (args[0] === "api") return result
    return { code: 0, stdout: "", stderr: "" }
  }
}

type StandaloneFixture = {
  targetID: string
  taskID: string
  head: string
  base: string
  action: {
    id: string
    projectDirectory: string
    targetID: string
    taskID: string
    head: string
    pullRequestNumber: number
    pullRequestURL: string
    kind: "mergeReady"
    brief: string
  }
  repository: TaskRepository
  install(): void
  reopen(): TaskRepository
  submissionRow():
    | {
        submission_state: string
        action_id: string
        confirmed_at: number | null
        merged_at: string | null
        merge_commit: string | null
      }
    | undefined
  completionCount(): number
  cleanup(): void
}

function standaloneAutoMergeFixture(overrides: { mergePolicy?: string } = {}): StandaloneFixture {
  const root = mkdtempSync(join(tmpdir(), "lazers-auto-merge-"))
  const database = join(root, "tasks.sqlite")
  let repository = new TaskRepository(database, "/project")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const head = "d".repeat(40)
  const base = "e".repeat(40)
  const action = {
    id: "standalone-action",
    projectDirectory: "/project",
    targetID,
    taskID,
    head,
    pullRequestNumber: 8,
    pullRequestURL: "https://github.com/acme/project/pull/8",
    kind: "mergeReady" as const,
    brief: "ready",
  }
  const install = () => {
    installPrDelivery(repository)
    repository.atomic((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS code_review_integration_targets(
        project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
        branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
        remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
        review_policy_json TEXT,pull_request_json TEXT,observed_head TEXT NOT NULL,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,target_id));
        CREATE TABLE IF NOT EXISTS code_review_integration_target_tasks(
          project_directory TEXT,target_id TEXT,task_id TEXT,ordinal INTEGER
        );
      `)
      db.query(
        `INSERT INTO code_review_integration_targets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        "/project",
        targetID,
        "project",
        "feat/standalone",
        "main",
        base,
        "github",
        "github.com/acme/project",
        taskID,
        overrides.mergePolicy ?? "auto",
        "independent",
        null,
        JSON.stringify({ id: "PR_8", number: 8, url: action.pullRequestURL, title: null }),
        head,
        1,
        1,
      )
      db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
        "/project",
        targetID,
        taskID,
        0,
      )
      db.query(
        "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?)",
      ).run(
        "/project",
        targetID,
        JSON.stringify({
          state: "mergeReady",
          head,
          base: "main",
          baseRevision: base,
          observedAt: 1,
          openedAt: 1,
          brief: "ready",
          actionID: action.id,
          actionKey: JSON.stringify([head, base, "mergeReady", null]),
          acknowledged: {},
          items: {},
          reviewers: [],
        }),
      )
      db.query(
        "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,due_at) VALUES(?,?,?,?,?)",
      ).run(action.id, "/project", targetID, JSON.stringify(action), 1)
    })
    const delivery = new PrDeliveryStore(repository)
    delivery.bind({
      projectDirectory: "/project",
      taskID,
      targetID,
      remote: "github",
      repository: "github.com/acme/project",
      pullRequestID: "PR_8",
      pullRequestNumber: 8,
      pullRequestURL: action.pullRequestURL,
      branch: "feat/standalone",
      baseBranch: "main",
      baseRevision: base,
      reviewedHead: head,
    })
    delivery.observe("/project", targetID, {
      repository: "github.com/acme/project",
      pullRequestNumber: 8,
      pullRequestURL: action.pullRequestURL,
      branch: "feat/standalone",
      head,
      base: "main",
      baseRevision: base,
      state: "OPEN",
      draft: false,
      mergedAt: null,
      authoritative: true,
      stackStatus: "standalone",
    })
  }
  return {
    targetID,
    taskID,
    head,
    base,
    action,
    get repository() {
      return repository
    },
    install,
    reopen() {
      repository.close()
      repository = new TaskRepository(database, "/project")
      installPrDelivery(repository)
      return repository
    },
    submissionRow() {
      return (
        repository.read((db) =>
          db
            .query<
              {
                submission_state: string
                action_id: string
                confirmed_at: number | null
                merged_at: string | null
                merge_commit: string | null
              },
              [string, string]
            >(
              `SELECT submission_state,action_id,confirmed_at,merged_at,merge_commit
             FROM runner_pr_auto_merge_submissions WHERE project_directory=? AND target_id=?`,
            )
            .get("/project", targetID),
        ) ?? undefined
      )
    },
    completionCount() {
      return repository.read(
        (db) =>
          db
            .query<{ count: number }, [string]>(
              "SELECT count(*) AS count FROM runner_pr_auto_merge_completions WHERE project_directory=?",
            )
            .get("/project")!.count,
      )
    },
    cleanup() {
      repository.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test("GitHub not offering deferred auto-merge submits an ordinary immediate merge on the reviewed head", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const calls: string[][] = []
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        host: {
          observePullRequest: async () =>
            standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
        },
        command: mergeMethodsCommand(calls),
      }),
    ).toBe("submitted")
    expect(calls).toEqual([
      [
        "api",
        "--hostname",
        "github.com",
        "repos/acme/project",
        "--jq",
        "{allow_squash_merge,allow_merge_commit,allow_rebase_merge}",
      ],
      [
        "pr",
        "merge",
        "8",
        "--match-head-commit",
        f.head,
        "--merge",
        "--repo",
        "github.com/acme/project",
      ],
    ])
    expect(f.submissionRow()).toMatchObject({
      submission_state: "submitted",
      action_id: f.action.id,
      confirmed_at: null,
    })
    expect(f.completionCount()).toBe(0)
    const delivery = new PrDeliveryStore(f.repository)
    expect(
      delivery.observe(
        "/project",
        f.targetID,
        landedStandaloneRemote(f.head, f.base, "2026-12-08T15:00:00Z"),
      ).state,
    ).toBe("merged")
    expect(f.submissionRow()).toMatchObject({
      submission_state: "submitted",
      confirmed_at: expect.any(Number),
      merged_at: "2026-12-08T15:00:00Z",
      merge_commit: "f".repeat(40),
    })
    expect(f.completionCount()).toBe(1)
    const completion = f.repository.read((db) =>
      db
        .query<{ action_json: string }, [string]>(
          "SELECT action_json FROM runner_pr_auto_merge_completions WHERE project_directory=?",
        )
        .get("/project")!,
    )
    expect(JSON.parse(completion.action_json)).toMatchObject({
      kind: "autoMergeCompleted",
      taskID: f.taskID,
      targetID: f.targetID,
      pullRequestNumber: 8,
      pullRequestURL: "https://github.com/acme/project/pull/8",
    })
  } finally {
    f.cleanup()
  }
})

test("a deferred submission that does not take effect falls through to an immediate merge", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const calls: string[][] = []
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        // GitHub accepts the deferred request but never shows it enabled.
        host: {
          observePullRequest: async () =>
            standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: true })),
        },
        command: mergeMethodsCommand(calls),
      }),
    ).toBe("submitted")
    expect(calls.map((args) => args.join(" "))).toEqual([
      "api --hostname github.com repos/acme/project --jq {allow_squash_merge,allow_merge_commit,allow_rebase_merge}",
      `pr merge 8 --auto --match-head-commit ${f.head} --merge --repo github.com/acme/project`,
      "api --hostname github.com repos/acme/project --jq {allow_squash_merge,allow_merge_commit,allow_rebase_merge}",
      `pr merge 8 --match-head-commit ${f.head} --merge --repo github.com/acme/project`,
    ])
    expect(f.submissionRow()).toMatchObject({
      submission_state: "submitted",
      action_id: f.action.id,
    })
  } finally {
    f.cleanup()
  }
})

test("a claimed standalone attempt recovers a lost acknowledgement from exact GitHub readback after restart", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  let enabled = false
  let enabledAt: string | null = null
  const calls: string[][] = []
  const host = {
    observePullRequest: async () =>
      standaloneRemote(
        f.head,
        f.base,
        standaloneReview(f.head, {
          autoMergeAllowed: true,
          autoMergeEnabled: enabled,
          autoMergeEnabledAt: enabledAt,
        }),
      ),
  }
  const command = async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    calls.push(args)
    if (args[0] === "api")
      return {
        code: 0,
        stdout: JSON.stringify({
          allow_squash_merge: false,
          allow_merge_commit: true,
          allow_rebase_merge: false,
        }),
        stderr: "",
      }
    enabled = true
    enabledAt = new Date(Date.now() + 1_000).toISOString()
    throw new Error("lost acknowledgement after GitHub accepted the request")
  }
  await expect(
    autoMergeReviewAction({
      repository: f.repository,
      controls: unavailableControls,
      directory: "/project",
      action: f.action,
      host,
      command,
    }),
  ).rejects.toThrow("lost acknowledgement")
  expect(f.submissionRow()).toMatchObject({ submission_state: "attempted" })
  const reopened = f.reopen()
  const callsBeforeRecovery = calls.length
  expect(
    await autoMergeReviewAction({
      repository: reopened,
      controls: unavailableControls,
      directory: "/project",
      action: f.action,
      host,
      command,
    }),
  ).toBe("submitted")
  expect(calls).toHaveLength(callsBeforeRecovery)
  expect(f.submissionRow()).toMatchObject({ submission_state: "submitted" })
  expect(
    new PrDeliveryStore(reopened).observe(
      "/project",
      f.targetID,
      landedStandaloneRemote(f.head, f.base, "2026-12-08T15:00:00Z"),
    ).state,
  ).toBe("merged")
  expect(f.completionCount()).toBe(1)
  f.cleanup()
})

test("a lost immediate-merge acknowledgement is confirmed from the exact landed readback after restart", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  let merged = false
  let mergedAt: string | null = null
  const calls: string[][] = []
  const host = {
    observePullRequest: async () =>
      merged
        ? {
            ...standaloneRemote(f.head, f.base),
            state: "MERGED" as const,
            mergedAt: mergedAt!,
            mergeCommit: "f".repeat(40),
          }
        : standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
  }
  const command = async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    calls.push(args)
    if (args[0] === "api")
      return {
        code: 0,
        stdout: JSON.stringify({
          allow_squash_merge: false,
          allow_merge_commit: true,
          allow_rebase_merge: false,
        }),
        stderr: "",
      }
    merged = true
    mergedAt = new Date(Date.now() + 1_000).toISOString()
    throw new Error("lost acknowledgement after GitHub merged the pull request")
  }
  await expect(
    autoMergeReviewAction({
      repository: f.repository,
      controls: unavailableControls,
      directory: "/project",
      action: f.action,
      host,
      command,
    }),
  ).rejects.toThrow("lost acknowledgement")
  expect(f.submissionRow()).toMatchObject({ submission_state: "attempted" })
  const reopened = f.reopen()
  const callsBeforeRecovery = calls.length
  expect(
    await autoMergeReviewAction({
      repository: reopened,
      controls: unavailableControls,
      directory: "/project",
      action: f.action,
      host,
      command,
    }),
  ).toBe("submitted")
  expect(calls).toHaveLength(callsBeforeRecovery)
  expect(f.submissionRow()).toMatchObject({ submission_state: "submitted" })
  expect(
    new PrDeliveryStore(reopened).observe(
      "/project",
      f.targetID,
      landedStandaloneRemote(f.head, f.base, mergedAt!),
    ).state,
  ).toBe("merged")
  expect(f.completionCount()).toBe(1)
  f.cleanup()
})

test("a delivery readback during a live immediate merge does not lose the acknowledgement", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const delivery = new PrDeliveryStore(f.repository)
    const calls: string[][] = []
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        host: {
          observePullRequest: async () =>
            standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
        },
        command: async (_directory, _executable, args) => {
          calls.push(args)
          if (args[0] === "api")
            return {
              code: 0,
              stdout: JSON.stringify({
                allow_squash_merge: false,
                allow_merge_commit: true,
                allow_rebase_merge: false,
              }),
              stderr: "",
            }
          // An explicit reconciliation reads GitHub while the merge command runs:
          // the PR is still open and an immediate merge enables no auto-merge.
          expect(
            delivery.observe(
              "/project",
              f.targetID,
              standaloneRemote(
                f.head,
                f.base,
                standaloneReview(f.head, { autoMergeAllowed: false }),
              ),
            ).state,
          ).toBe("standalone")
          return { code: 0, stdout: "", stderr: "" }
        },
      }),
    ).toBe("submitted")
    expect(calls.map((args) => args[0])).toEqual(["api", "pr"])
    expect(
      delivery.observe(
        "/project",
        f.targetID,
        landedStandaloneRemote(f.head, f.base, "2026-12-08T15:00:00Z"),
      ).state,
    ).toBe("merged")
    expect(f.submissionRow()).toMatchObject({
      submission_state: "submitted",
      confirmed_at: expect.any(Number),
      merged_at: "2026-12-08T15:00:00Z",
    })
    expect(f.completionCount()).toBe(1)
  } finally {
    f.cleanup()
  }
})

test("an action re-run after a delivery-first confirmation reports submitted", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  let merged = false
  let mergedAt: string | null = null
  const host = {
    observePullRequest: async () =>
      merged
        ? {
            ...standaloneRemote(f.head, f.base),
            state: "MERGED" as const,
            mergedAt: mergedAt!,
            mergeCommit: "f".repeat(40),
          }
        : standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
  }
  const command = async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    if (args[0] === "api")
      return {
        code: 0,
        stdout: JSON.stringify({
          allow_squash_merge: false,
          allow_merge_commit: true,
          allow_rebase_merge: false,
        }),
        stderr: "",
      }
    merged = true
    mergedAt = new Date(Date.now() + 1_000).toISOString()
    throw new Error("lost acknowledgement after GitHub merged the pull request")
  }
  await expect(
    autoMergeReviewAction({
      repository: f.repository,
      controls: unavailableControls,
      directory: "/project",
      action: f.action,
      host,
      command,
    }),
  ).rejects.toThrow("lost acknowledgement")
  const reopened = f.reopen()
  // The delivery observation lands before the re-run action confirms the attempt.
  expect(
    new PrDeliveryStore(reopened).observe(
      "/project",
      f.targetID,
      landedStandaloneRemote(f.head, f.base, mergedAt!),
    ).state,
  ).toBe("merged")
  expect(f.completionCount()).toBe(1)
  expect(
    await autoMergeReviewAction({
      repository: reopened,
      controls: unavailableControls,
      directory: "/project",
      action: f.action,
      host,
      command,
    }),
  ).toBe("submitted")
  f.cleanup()
})

test("an action re-run before delivery catches up reports submitted for an acknowledged merge", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  let merged = false
  const host = {
    observePullRequest: async () =>
      merged
        ? {
            ...standaloneRemote(f.head, f.base),
            state: "MERGED" as const,
            mergedAt: new Date(Date.now() + 1_000).toISOString(),
            mergeCommit: "f".repeat(40),
          }
        : standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
  }
  const command = async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    if (args[0] === "api")
      return {
        code: 0,
        stdout: JSON.stringify({
          allow_squash_merge: false,
          allow_merge_commit: true,
          allow_rebase_merge: false,
        }),
        stderr: "",
      }
    merged = true
    return { code: 0, stdout: "", stderr: "" }
  }
  const input = {
    repository: f.repository,
    controls: unavailableControls,
    directory: "/project",
    action: f.action,
    host,
    command,
  }
  // The first run acknowledges the immediate merge; the action's disposition
  // is never recorded and delivery has not observed the merge yet.
  expect(await autoMergeReviewAction(input)).toBe("submitted")
  expect(f.submissionRow()).toMatchObject({ submission_state: "submitted" })
  // The re-run sees the landed merge while delivery is still standalone.
  expect(await autoMergeReviewAction(input)).toBe("submitted")
  f.cleanup()
})

test("a repository without a permitted merge method stays operator-controlled", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const calls: string[][] = []
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        host: {
          observePullRequest: async () =>
            standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
        },
        command: mergeMethodsCommand(calls, {
          code: 0,
          stdout: JSON.stringify({
            allow_squash_merge: false,
            allow_merge_commit: false,
            allow_rebase_merge: false,
          }),
          stderr: "",
        }),
      }),
    ).toBe("manual")
    expect(calls.map((args) => args[0])).toEqual(["api"])
    expect(f.submissionRow()).toBeUndefined()
    expect(f.completionCount()).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("unmet review gates and a non-mergeable PR produce no merge submission", async () => {
  for (const review of [
    standaloneReview("d".repeat(40), { decision: "CHANGES_REQUESTED" }),
    standaloneReview("d".repeat(40), { mergeable: "CONFLICTING" }),
  ]) {
    const f = standaloneAutoMergeFixture()
    f.install()
    try {
      const calls: string[][] = []
      expect(
        await autoMergeReviewAction({
          repository: f.repository,
          controls: unavailableControls,
          directory: "/project",
          action: f.action,
          host: { observePullRequest: async () => standaloneRemote(f.head, f.base, review) },
          command: mergeMethodsCommand(calls),
        }),
      ).toBe("retry")
      expect(calls).toEqual([])
      expect(f.submissionRow()).toBeUndefined()
      expect(f.completionCount()).toBe(0)
    } finally {
      f.cleanup()
    }
  }
})

function failedImmediateMergeCommand(calls: string[][]) {
  return async (_directory: string, _executable: "git" | "gh", args: string[]) => {
    calls.push(args)
    if (args[0] === "api")
      return {
        code: 0,
        stdout: JSON.stringify({
          allow_squash_merge: false,
          allow_merge_commit: true,
          allow_rebase_merge: false,
        }),
        stderr: "",
      }
    return { code: 1, stdout: "", stderr: "the merge failed" }
  }
}

test("a cleanly failed immediate merge cancels its record even on an open head", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const calls: string[][] = []
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        host: {
          observePullRequest: async () =>
            standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
        },
        command: failedImmediateMergeCommand(calls),
      }),
    ).toBe("retry")
    expect(calls.map((args) => args[0])).toEqual(["api", "pr"])
    expect(f.submissionRow()).toMatchObject({ submission_state: "cancelled" })
    expect(f.completionCount()).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("a foreign merge on the same head after a cleanly failed immediate submission is never attributed", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const calls: string[][] = []
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        host: {
          observePullRequest: async () =>
            standaloneRemote(f.head, f.base, standaloneReview(f.head, { autoMergeAllowed: false })),
        },
        command: failedImmediateMergeCommand(calls),
      }),
    ).toBe("retry")
    expect(f.submissionRow()).toMatchObject({ submission_state: "cancelled" })
    // The PR later merges on the same head, but nothing LAZERS submitted landed.
    // The merge postdates the failed attempt, so a stale record would confirm.
    expect(
      new PrDeliveryStore(f.repository).observe(
        "/project",
        f.targetID,
        landedStandaloneRemote(f.head, f.base, new Date(Date.now() + 1_000).toISOString()),
      ).state,
    ).toBe("merged")
    expect(f.submissionRow()).toMatchObject({
      submission_state: "cancelled",
      confirmed_at: null,
    })
    expect(f.completionCount()).toBe(0)
    const attentionJson = f.repository.read((db) =>
      db
        .query<{ attentionJson: string | null }, [string, string]>(
          `SELECT attention_json AS attentionJson FROM runner_pr_auto_merge_submissions
           WHERE project_directory=? AND target_id=?`,
        )
        .get("/project", f.targetID),
    )?.attentionJson
    expect(attentionJson ?? null).toBeNull()
  } finally {
    f.cleanup()
  }
})

test("a cleanly failed immediate merge cancels its record when the reconciliation readback fails", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    let observations = 0
    expect(
      await autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        host: {
          observePullRequest: async () => {
            observations += 1
            if (observations > 1) throw new Error("the readback is unavailable")
            return standaloneRemote(
              f.head,
              f.base,
              standaloneReview(f.head, { autoMergeAllowed: false }),
            )
          },
        },
        command: failedImmediateMergeCommand([]),
      }),
    ).toBe("retry")
    expect(f.submissionRow()).toMatchObject({ submission_state: "cancelled" })
    expect(f.completionCount()).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("an aborted reconciliation still cancels the failed submission and propagates the abort", async () => {
  const f = standaloneAutoMergeFixture()
  f.install()
  try {
    const controller = new AbortController()
    let observations = 0
    await expect(
      autoMergeReviewAction({
        repository: f.repository,
        controls: unavailableControls,
        directory: "/project",
        action: f.action,
        lease: { signal: controller.signal, assertCurrent: () => {} },
        host: {
          observePullRequest: async () => {
            observations += 1
            if (observations > 1) throw new Error("the readback is unavailable")
            return standaloneRemote(
              f.head,
              f.base,
              standaloneReview(f.head, { autoMergeAllowed: false }),
            )
          },
        },
        command: async (_directory, _executable, args) => {
          if (args[0] === "api")
            return {
              code: 0,
              stdout: JSON.stringify({
                allow_squash_merge: false,
                allow_merge_commit: true,
                allow_rebase_merge: false,
              }),
              stderr: "",
            }
          controller.abort()
          return { code: 1, stdout: "", stderr: "the merge failed" }
        },
      }),
    ).rejects.toThrow(/aborted/i)
    expect(f.submissionRow()).toMatchObject({ submission_state: "cancelled" })
    expect(f.completionCount()).toBe(0)
  } finally {
    f.cleanup()
  }
})
