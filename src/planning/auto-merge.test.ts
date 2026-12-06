import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../storage.ts"
import { installPrDelivery, PrDeliveryStore } from "../runner/pr-delivery/store.ts"
import { autoMergeReviewAction } from "./auto-merge.ts"
import { deliverDueReviewActions } from "../runner/pr-delivery/review-watch.ts"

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
    enabled = true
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
  enabled = false
  allowed = false
  expect(
    await autoMergeReviewAction({
      repository,
      controls,
      directory: "/project",
      action,
      host,
      command,
    }),
  ).toBe("manual")
  expect(calls).toEqual([])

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
