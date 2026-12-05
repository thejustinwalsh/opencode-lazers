import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { installStackWatchSchema, StackWatchStore } from "./store.ts"
import { StackWatchService } from "./service.ts"
import {
  installPublication,
  type PublicationResult,
  type PublicationRow,
} from "../publication/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { installCodeReviewSchema } from "../../code-review/comparisons/store.ts"

const paths: string[] = []
const repositories: TaskRepository[] = []

function repository() {
  const root = mkdtempSync(join(tmpdir(), "lazers-stack-watch-"))
  paths.push(root)
  const value = new TaskRepository(join(root, "tasks.sqlite"), "/project")
  value.installSchema(
    "runner-stack-watch-test",
    2,
    ["runner_stack_watches", "runner_stack_watch_members"],
    installStackWatchSchema,
  )
  installPublication(value)
  repositories.push(value)
  return value
}

function watchRepository() {
  const value = repository()
  new CodeReviewIntegrationTargetStore(value)
  value.atomic((db) => {
    const insert = db.query(
      "INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,repository,branch,base_branch,base_revision,observed_head,pull_request_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    )
    for (const [targetID, number, branch, head] of [
      ["bottom", 500, "feat/bottom", "a".repeat(40)],
      ["middle", 3, "feat/middle", "b".repeat(40)],
      ["top", 100, "feat/top", "c".repeat(40)] as const,
    ])
      insert.run(
        "/project",
        targetID,
        "project",
        "github.com/acme/project",
        branch,
        "main",
        head,
        head,
        JSON.stringify({ number }),
        0,
        0,
      )
  })
  return value
}

function publicationEnrollmentFixture() {
  const repo = repository()
  const parentID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  const childID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  const parentTaskID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
  const childTaskID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
  repo.atomic((db) => {
    db.exec(
      "CREATE TABLE runner_reviewed_parent_refs(project_directory TEXT, parent_task_id TEXT, child_task_id TEXT)",
    )
    db.query("INSERT INTO runner_reviewed_parent_refs VALUES(?,?,?)").run(
      "/project",
      parentTaskID,
      childTaskID,
    )
    installCodeReviewSchema(db)
    const insert = db.query(
      `INSERT INTO code_review_integration_targets(
        project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,repository,
        landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    insert.run(
      "/project",
      parentID,
      "project",
      "feat/parent",
      "main",
      "a".repeat(40),
      "github",
      "github.com/acme/project",
      parentTaskID,
      "manual",
      "independent",
      JSON.stringify({
        id: "pr-parent",
        number: 21,
        url: "https://github.com/acme/project/pull/21",
        title: "Parent",
      }),
      "a".repeat(40),
      0,
      0,
    )
    insert.run(
      "/project",
      childID,
      "project",
      "feat/child",
      "feat/parent",
      "b".repeat(40),
      "github",
      "github.com/acme/project",
      childTaskID,
      "manual",
      "independent",
      null,
      "b".repeat(40),
      0,
      0,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      "/project",
      parentID,
      parentTaskID,
      0,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      "/project",
      childID,
      childTaskID,
      0,
    )
  })
  return {
    repo,
    parentID,
    childID,
    parentTaskID,
    childTaskID,
    row: {
      projectDirectory: "/project",
      taskID: childTaskID,
      targetID: childID,
      remote: "github",
      repository: "github.com/acme/project",
      state: "publishing",
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      leaseOwner: "owner",
      leaseExpiresAt: 1_000,
      createdAt: 0,
      updatedAt: 0,
      id: "publication",
      reviewedCommit: "b".repeat(40),
      headBranch: "feat/child",
      baseBranch: "feat/parent",
      publishedCommit: null,
    } satisfies PublicationRow,
    result: {
      pullRequestID: "pr-child",
      pullRequestNumber: 22,
      pullRequestURL: "https://github.com/acme/project/pull/22",
      pullRequestTitle: "Child",
    } satisfies PublicationResult,
  }
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close()
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true })
})

test("a stack watch persists its ordered remote facts and resumes after restart", async () => {
  const repo = watchRepository()
  repo.atomic((db) =>
    db
      .query(
        "INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,repository,branch,base_branch,base_revision,observed_head,pull_request_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "/project",
        "target",
        "project",
        "github.com/acme/project",
        "feat/base",
        "main",
        "a".repeat(40),
        "a".repeat(40),
        JSON.stringify({ number: 21 }),
        0,
        0,
      ),
  )
  let now = 1_000
  let calls = 0
  const host = {
    async observeStack() {
      calls += 1
      return {
        status: "observed" as const,
        snapshot: {
          repository: "github.com/acme/project",
          stackNumber: 9,
          trunk: "main",
          members: [
            {
              number: 21,
              url: "https://github.com/acme/project/pull/21",
              state: "MERGED" as const,
              draft: false,
              branch: "feat/base",
              head: "a".repeat(40),
              base: "main",
              mergedAt: "2026-12-05T01:00:00Z",
            },
            {
              number: 22,
              url: "https://github.com/acme/project/pull/22",
              state: "OPEN" as const,
              draft: false,
              branch: "feat/top",
              head: "b".repeat(40),
              base: "feat/base",
              mergedAt: null,
            },
          ],
        },
      }
    },
  }
  const first = new StackWatchService({
    repository: repo,
    host,
    directory: "/project",
    now: () => now,
  })
  first.enroll({
    projectDirectory: "/project",
    taskID: "task",
    targetID: "target",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 9,
    pullRequestNumber: 21,
    selectedThrough: 21,
  })
  await first.tick()
  expect(calls).toBe(1)
  expect(new StackWatchStore(repo).readForTask("/project", "target")).toMatchObject({
    stackNumber: 9,
    selectedThrough: 21,
    memberPullRequest: 21,
    memberState: "MERGED",
    topPullRequest: 22,
    status: "merged",
  })
  await first.stop()
  now += 61_000
  const restarted = new StackWatchService({
    repository: repo,
    host,
    directory: "/project",
    now: () => now,
  })
  await restarted.tick()
  expect(calls).toBe(2)
  await restarted.stop()
})

test("a failed observation stays durable and backs off without duplicating a request", async () => {
  const repo = repository()
  const now = 1_000
  let calls = 0
  const host = {
    observeStack: async () => {
      calls += 1
      throw new Error("GitHub unavailable")
    },
  }
  const service = new StackWatchService({
    repository: repo,
    host,
    directory: "/project",
    now: () => now,
  })
  service.enroll({
    projectDirectory: "/project",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 3,
  })
  await service.tick()
  expect(calls).toBe(1)
  const row = new StackWatchStore(repo).read("/project", "github.com/acme/project", 3)!
  expect(row).toMatchObject({ state: "retrying", attempts: 1, lastError: "GitHub unavailable" })
  await service.tick()
  expect(calls).toBe(1)
  await service.stop()
})

test("repeat enrollment updates binding without stealing an active poll lease", () => {
  const repo = watchRepository()
  const store = new StackWatchStore(repo)
  store.enroll(
    {
      projectDirectory: "/project",
      taskID: "task-bottom",
      targetID: "bottom",
      remote: "github",
      repository: "github.com/acme/project",
      stackNumber: 4,
      pullRequestNumber: 500,
    },
    1_000,
  )
  expect(store.readForTask("/project", "bottom")).toMatchObject({
    taskID: "task-bottom",
    targetID: "bottom",
    memberPullRequest: 500,
    memberState: null,
  })
  const claimed = store.due("poller-a", 1_000, 120_000, 1)
  expect(claimed).toHaveLength(1)
  store.enroll(
    {
      projectDirectory: "/project",
      taskID: "task-bottom-retry",
      targetID: "bottom",
      remote: "github",
      repository: "github.com/acme/project",
      stackNumber: 4,
      pullRequestNumber: 500,
    },
    1_100,
  )
  expect(store.read("/project", "github.com/acme/project", 4)).toMatchObject({
    state: "polling",
    leaseOwner: "poller-a",
    leaseExpiresAt: 121_000,
  })
  expect(store.due("poller-b", 1_100, 120_000, 1)).toHaveLength(0)
})

test("poll timeout aborts the host request and records a retry", async () => {
  const repo = repository()
  let aborted = false
  const host = {
    observeStack: async (_input: unknown, signal?: AbortSignal) =>
      await new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true
            reject(new Error("aborted"))
          },
          { once: true },
        )
      }),
  }
  const service = new StackWatchService({
    repository: repo,
    host,
    directory: "/project",
    timeoutMs: 5,
  })
  service.enroll({
    projectDirectory: "/project",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 5,
  })
  await service.tick()
  expect(aborted).toBe(true)
  expect(new StackWatchStore(repo).read("/project", "github.com/acme/project", 5)).toMatchObject({
    state: "retrying",
    lastError: "aborted",
  })
  await service.stop()
})

test("canonical stack merge claims prevent duplicate submission and require a fresh selection", () => {
  const repo = watchRepository()
  repo.atomic((db) => {
    db.query(
      "INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,repository,branch,base_branch,base_revision,observed_head,pull_request_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      "/project",
      "target-claim",
      "project",
      "github.com/acme/project",
      "feat/claim",
      "main",
      "a".repeat(40),
      "a".repeat(40),
      JSON.stringify({ number: 81 }),
      0,
      0,
    )
  })
  const store = new StackWatchStore(repo)
  store.enroll(
    {
      projectDirectory: "/project",
      targetID: "target-claim",
      remote: "github",
      repository: "github.com/acme/project",
      stackNumber: 8,
      pullRequestNumber: 81,
    },
    1_000,
  )
  const members = [
    { number: 81, branch: "feat/claim", head: "a".repeat(40), base: "main", predecessor: null },
  ]
  const selection = { mode: "through" as const, through: 81, trunk: "main", members }
  store.select("/project", "target-claim", selection, "main", 1_000)
  expect(() =>
    store.claimMerge("/project", "target-claim", selection, "session-a", 1_000, 100),
  ).not.toThrow()
  expect(() =>
    store.claimMerge("/project", "target-claim", selection, "session-b", 1_050, 100),
  ).toThrow("already in progress")
  expect(() =>
    store.claimMerge("/project", "target-claim", selection, "session-b", 2_000, 100),
  ).toThrow("already in progress")
  store.finishMerge("/project", "target-claim", "session-a", "submitted", null, 2_002)
  expect(
    store.resolveSubmittedMerge("/project", "target-claim", [
      {
        repository: "github.com/acme/project",
        number: 81,
        url: "https://github.com/acme/project/pull/81",
        state: "MERGED",
        draft: false,
        branch: "feat/claim",
        base: "main",
        head: "a".repeat(40),
        mergedAt: "2026-12-05T00:00:01Z",
        mergeCommit: null,
      },
    ]),
  ).toBe(true)
  store.clearSelection("/project", "target-claim", true, 2_003)
  store.select(
    "/project",
    "target-claim",
    {
      mode: "through",
      through: 81,
      members: [
        { number: 81, branch: "feat/claim", head: "b".repeat(40), base: "main", predecessor: null },
      ],
    },
    "main",
    2_004,
  )
  expect(() =>
    store.claimMerge("/project", "target-claim", selection, "session-b", 2_005, 100),
  ).toThrow("changed the merge selection")
  const changed = {
    ...selection,
    members: [
      { number: 81, branch: "feat/claim", head: "b".repeat(40), base: "main", predecessor: null },
    ],
  }
  expect(() =>
    store.claimMerge("/project", "target-claim", changed, "session-b", 2_006, 100),
  ).toThrow("enrolled reviewed commit")
  repo.atomic((db) =>
    db
      .query(
        "UPDATE code_review_integration_targets SET observed_head=? WHERE target_id='target-claim'",
      )
      .run("b".repeat(40)),
  )
  expect(() =>
    store.claimMerge(
      "/project",
      "target-claim",
      {
        mode: "through",
        through: 81,
        trunk: "main",
        members: [
          {
            number: 81,
            branch: "feat/claim",
            head: "b".repeat(40),
            base: "main",
            predecessor: null,
          },
        ],
      },
      "session-b",
      2_006,
      100,
    ),
  ).not.toThrow()
})

test("same-stack confirmation requires the selected destination and immediate chain", () => {
  const repo = watchRepository()
  repo.atomic((db) =>
    db
      .query(
        "INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,repository,branch,base_branch,base_revision,observed_head,pull_request_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "/project",
        "target-same-stack",
        "project",
        "github.com/acme/project",
        "feat/same-stack",
        "main",
        "a".repeat(40),
        "a".repeat(40),
        JSON.stringify({ number: 91 }),
        0,
        0,
      ),
  )
  const store = new StackWatchStore(repo)
  const watch = store.enroll({
    projectDirectory: "/project",
    targetID: "target-same-stack",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 11,
    pullRequestNumber: 91,
  })
  const selection = {
    mode: "through" as const,
    through: 91,
    trunk: "main",
    members: [
      {
        number: 91,
        branch: "feat/same-stack",
        head: "a".repeat(40),
        base: "main",
        predecessor: null,
      },
    ],
  }
  store.select("/project", "target-same-stack", selection, "main")
  store.claimMerge("/project", "target-same-stack", selection, "same-stack-owner")
  store.finishMerge("/project", "target-same-stack", "same-stack-owner", "submitted", null)
  const [claimed] = store.due("same-stack-watcher", Date.now(), 10_000, 1)
  expect(claimed).toBeDefined()
  expect(
    store.recordObserved(
      "same-stack-watcher",
      watch.id,
      [
        {
          watchID: watch.id,
          number: 91,
          state: "MERGED",
          mergedAt: "2026-12-05T00:00:01Z",
          headRefName: "feat/same-stack",
          headRefOid: "a".repeat(40),
          baseRefName: "release",
          baseRefOid: null,
          observedAt: Date.now(),
        },
      ],
      Date.now(),
      { trunk: "main" },
    ),
  ).toBe(true)
  expect(store.readMergeClaim("/project", "target-same-stack")).toBeDefined()
  expect(store.due("restart-watcher", Date.now() + 61_000, 10_000, 1).map((row) => row.id)).toEqual(
    [watch.id],
  )
})

test("a moved task resolves its own old claim instead of another watch", () => {
  const repo = watchRepository()
  const store = new StackWatchStore(repo)
  const oldWatch = store.enroll({
    projectDirectory: "/project",
    targetID: "bottom",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 8,
    pullRequestNumber: 500,
  })
  const newWatch = store.enroll({
    projectDirectory: "/project",
    targetID: "middle",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 9,
    pullRequestNumber: 3,
  })
  const selection = {
    mode: "through" as const,
    through: 500,
    trunk: "main",
    members: [
      { number: 500, branch: "feat/bottom", head: "a".repeat(40), base: "main", predecessor: null },
    ],
  }
  store.select("/project", "bottom", selection, "main")
  store.claimMerge("/project", "bottom", selection, "old-owner")
  store.finishMerge("/project", "bottom", "old-owner", "submitted", null)
  repo.atomic((db) => {
    db.query("DELETE FROM runner_stack_watch_targets WHERE watch_id=? AND target_id=?").run(
      oldWatch.id,
      "bottom",
    )
    db.query(
      "INSERT INTO runner_stack_watch_targets(watch_id,target_id,task_id,pull_request_number,ordinal,created_at) VALUES(?,?,?,?,?,?)",
    ).run(newWatch.id, "bottom", null, 500, 99, Date.now())
  })
  expect(store.readMergeClaim("/project", "bottom")?.trunk).toBe("main")
  expect(
    store.resolveSubmittedMerge("/project", "bottom", [
      {
        repository: "github.com/acme/project",
        number: 500,
        url: "https://github.com/acme/project/pull/500",
        state: "MERGED",
        draft: false,
        branch: "feat/bottom",
        base: "main",
        head: "a".repeat(40),
        mergedAt: "2026-12-05T00:00:01Z",
        mergeCommit: null,
      },
    ]),
  ).toBe(true)
  expect(store.readMergeClaim("/project", "bottom")).toBeUndefined()
})

test("legacy submitted claims can be retired after exact-head merge observations", () => {
  const repo = watchRepository()
  const store = new StackWatchStore(repo)
  const watch = store.enroll({
    projectDirectory: "/project",
    targetID: "bottom",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 12,
    pullRequestNumber: 500,
  })
  repo.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_stack_merge_claims(project_directory,repository,stack_number,target_id,state,selection,selected_through,selected_trunk,members_json,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        "/project",
        "github.com/acme/project",
        12,
        "bottom",
        "submitted",
        "through",
        500,
        null,
        JSON.stringify([{ number: 500, branch: "feat/bottom", head: "a".repeat(40) }]),
        0,
        0,
      ),
  )
  expect(
    store.retireLegacySubmittedMerge("/project", "bottom", [
      {
        repository: "github.com/acme/project",
        number: 500,
        url: "https://github.com/acme/project/pull/500",
        state: "MERGED",
        draft: false,
        branch: "feat/bottom",
        base: "main",
        head: "a".repeat(40),
        mergedAt: "2026-12-05T00:00:01Z",
        mergeCommit: null,
      },
    ]),
  ).toBe(true)
  expect(store.readMergeClaim("/project", "bottom")).toBeUndefined()
  expect(watch.selectedMembers).toBeNull()
})

test("a PR cannot be claimed by two stack groups", () => {
  const repo = watchRepository()
  const store = new StackWatchStore(repo)
  store.enroll({
    projectDirectory: "/project",
    targetID: "bottom",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 13,
    pullRequestNumber: 500,
  })
  store.enroll({
    projectDirectory: "/project",
    targetID: "middle",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 14,
    pullRequestNumber: 3,
  })
  const selection = {
    mode: "through" as const,
    through: 500,
    trunk: "main",
    members: [
      { number: 500, branch: "feat/bottom", head: "a".repeat(40), base: "main", predecessor: null },
    ],
  }
  store.select("/project", "bottom", selection, "main")
  store.claimMerge("/project", "bottom", selection, "first-owner")
  store.select("/project", "middle", selection, "main")
  expect(() => store.claimMerge("/project", "middle", selection, "second-owner")).toThrow(
    "another outstanding stack merge claim",
  )
})

test("each target reads its bound member despite PR-number order and can resume after a closed hold", async () => {
  const repo = watchRepository()
  let now = 1_000
  let calls = 0
  let phase: "open" | "closed" | "reopened" | "terminal" = "open"
  const member = (
    number: number,
    branch: string,
    head: string,
    state: "OPEN" | "CLOSED" | "MERGED",
  ) => ({
    number,
    url: `https://github.com/acme/project/pull/${number}`,
    state,
    draft: false,
    branch,
    head,
    base: "main",
    mergedAt: state === "MERGED" ? "2026-12-05T01:00:00Z" : null,
  })
  const host = {
    async observeStack() {
      calls += 1
      const state = phase === "closed" || phase === "terminal" ? "CLOSED" : "OPEN"
      return {
        status: "observed" as const,
        snapshot: {
          repository: "github.com/acme/project",
          stackNumber: 9,
          trunk: "main",
          members: [
            member(500, "feat/bottom", "a".repeat(40), state),
            member(3, "feat/middle", "b".repeat(40), phase === "terminal" ? "MERGED" : "OPEN"),
            member(100, "feat/top", "c".repeat(40), phase === "terminal" ? "MERGED" : "OPEN"),
          ],
        },
      }
    },
  }
  const service = new StackWatchService({
    repository: repo,
    host,
    directory: "/project",
    now: () => now,
  })
  service.enroll({
    projectDirectory: "/project",
    taskID: "task-bottom",
    targetID: "bottom",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 9,
    pullRequestNumber: 500,
  })
  service.enroll({
    projectDirectory: "/project",
    taskID: "task-middle",
    targetID: "middle",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 9,
    pullRequestNumber: 3,
  })
  service.enroll({
    projectDirectory: "/project",
    taskID: "task-top",
    targetID: "top",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 9,
    pullRequestNumber: 100,
  })
  await service.tick()
  expect(new StackWatchStore(repo).readForTask("/project", "bottom")).toMatchObject({
    taskID: "task-bottom",
    targetID: "bottom",
    memberPullRequest: 500,
    memberState: "OPEN",
  })
  expect(new StackWatchStore(repo).readForTask("/project", "middle")).toMatchObject({
    taskID: "task-middle",
    targetID: "middle",
    memberPullRequest: 3,
    memberState: "OPEN",
    topState: "OPEN",
    watchState: "ready",
  })
  expect(new StackWatchStore(repo).readForTask("/project", "top")).toMatchObject({
    taskID: "task-top",
    targetID: "top",
    memberPullRequest: 100,
    memberState: "OPEN",
  })

  phase = "closed"
  now += 61_000
  await service.tick()
  expect(new StackWatchStore(repo).read("/project", "github.com/acme/project", 9)).toMatchObject({
    state: "ready",
    lastError: "Pull request #500 is closed without a merge",
  })

  phase = "reopened"
  service.enroll({
    projectDirectory: "/project",
    targetID: "bottom",
    remote: "github",
    repository: "github.com/acme/project",
    stackNumber: 9,
    pullRequestNumber: 500,
  })
  await service.tick()
  expect(new StackWatchStore(repo).readForTask("/project", "bottom")).toMatchObject({
    memberPullRequest: 500,
    memberState: "OPEN",
  })

  phase = "terminal"
  now += 61_000
  await service.tick()
  expect(new StackWatchStore(repo).read("/project", "github.com/acme/project", 9)).toMatchObject({
    state: "terminal",
  })
  const callsAtTerminal = 4
  expect(calls).toBe(callsAtTerminal)
  now += 61_000
  await service.tick()
  expect(calls).toBe(callsAtTerminal)
  await service.stop()
})

test("publication links a child to its parent stack before recording the watch", async () => {
  const { repo, parentID, childID, row, result } = publicationEnrollmentFixture()
  const calls: string[] = []
  const host = {
    observeStack: async (input: { pullRequest?: number }) => {
      calls.push(`observe:${input.pullRequest}`)
      return {
        status: "unavailable" as const,
        stage: "stack",
        reason: "No GitHub stack contains this pull request",
      }
    },
    linkStack: async (input: { parentPullRequest: number; childPullRequest: number }) => {
      calls.push(`link:${input.parentPullRequest}:${input.childPullRequest}`)
      return {
        repository: "github.com/acme/project",
        stackNumber: 9,
        trunk: "main",
        members: [
          {
            number: 21,
            url: "https://github.com/acme/project/pull/21",
            state: "OPEN" as const,
            draft: false,
            branch: "feat/parent",
            head: "a".repeat(40),
            base: "main",
            mergedAt: null,
          },
          {
            number: 22,
            url: "https://github.com/acme/project/pull/22",
            state: "OPEN" as const,
            draft: false,
            branch: "feat/child",
            head: "b".repeat(40),
            base: "feat/parent",
            mergedAt: null,
          },
        ],
      }
    },
  }
  const service = new StackWatchService({ repository: repo, host, directory: "/project" })
  const enrolled = await service.enrollPublished(row, result)
  expect(calls).toEqual(["observe:21", "link:21:22"])
  expect(enrolled).toMatchObject({ stackNumber: 9, targetID: childID })
  const store = new StackWatchStore(repo)
  expect(store.readForTarget("/project", parentID)?.id).toBe(enrolled?.id)
  expect(store.readForTarget("/project", childID)?.id).toBe(enrolled?.id)
})

test("publication enrollment recovers when linking succeeded before its response was lost", async () => {
  const fixture = publicationEnrollmentFixture()
  let attempt = 0
  const host = {
    observeStack: async (input: { pullRequest?: number }) => {
      attempt += 1
      if (attempt === 1)
        return {
          status: "unavailable" as const,
          stage: "stack",
          reason: "No GitHub stack contains this pull request",
        }
      return {
        status: "observed" as const,
        snapshot: {
          repository: "github.com/acme/project",
          stackNumber: 9,
          trunk: "main",
          members: [
            {
              number: 21,
              url: "https://github.com/acme/project/pull/21",
              state: "OPEN" as const,
              draft: false,
              branch: "feat/parent",
              head: "a".repeat(40),
              base: "main",
              mergedAt: null,
            },
            {
              number: 22,
              url: "https://github.com/acme/project/pull/22",
              state: "OPEN" as const,
              draft: false,
              branch: "feat/child",
              head: "b".repeat(40),
              base: "feat/parent",
              mergedAt: null,
            },
          ],
        },
      }
    },
    linkStack: async () => {
      throw new Error("response lost after GitHub accepted the link")
    },
  }
  const service = new StackWatchService({ repository: fixture.repo, host, directory: "/project" })
  await expect(service.enrollPublished(fixture.row, fixture.result)).rejects.toThrow(
    "response lost",
  )
  const enrolled = await service.enrollPublished(fixture.row, fixture.result)
  expect(enrolled).toMatchObject({ stackNumber: 9 })
  const store = new StackWatchStore(fixture.repo)
  expect(store.readForTarget("/project", fixture.parentID)?.id).toBe(enrolled?.id)
  expect(store.readForTarget("/project", fixture.childID)?.id).toBe(enrolled?.id)
})

test("a restart after remote linking adopts the observed stack before attempting another link", async () => {
  const fixture = publicationEnrollmentFixture()
  fixture.repo.atomic((db) =>
    db
      .query(
        "UPDATE code_review_integration_targets SET pull_request_json=? WHERE project_directory=? AND target_id=?",
      )
      .run(
        JSON.stringify({
          id: fixture.result.pullRequestID,
          number: fixture.result.pullRequestNumber,
          url: fixture.result.pullRequestURL,
          title: fixture.result.pullRequestTitle,
        }),
        "/project",
        fixture.childID,
      ),
  )
  const calls: string[] = []
  const service = new StackWatchService({
    repository: fixture.repo,
    directory: "/project",
    host: {
      observeStack: async (input: { pullRequest?: number }) => {
        calls.push(`observe:${input.pullRequest}`)
        return {
          status: "observed" as const,
          snapshot: {
            repository: "github.com/acme/project",
            stackNumber: 9,
            trunk: "main",
            members: [
              {
                number: 21,
                url: "https://github.com/acme/project/pull/21",
                state: "OPEN" as const,
                draft: false,
                branch: "feat/parent",
                head: "a".repeat(40),
                base: "main",
                mergedAt: null,
              },
              {
                number: 22,
                url: "https://github.com/acme/project/pull/22",
                state: "OPEN" as const,
                draft: false,
                branch: "feat/child",
                head: "b".repeat(40),
                base: "feat/parent",
                mergedAt: null,
              },
            ],
          },
        }
      },
      linkStack: async () => {
        throw new Error("the remote link already happened")
      },
    },
  })
  const enrolled = await service.enrollPublished(fixture.row, fixture.result, {
    hadBoundPullRequest: true,
    initialLinkPending: true,
  })
  expect(calls).toEqual(["observe:22"])
  expect(enrolled).toMatchObject({ stackNumber: 9, targetID: fixture.childID })
})

test("publication enrollment accepts an adjacent child retargeted after the parent merged", async () => {
  const fixture = publicationEnrollmentFixture()
  let appends = 0
  const host = {
    observeStack: async () => ({
      status: "observed" as const,
      snapshot: {
        repository: "github.com/acme/project",
        stackNumber: 9,
        trunk: "main",
        members: [
          {
            number: 21,
            url: "https://github.com/acme/project/pull/21",
            state: "MERGED" as const,
            draft: false,
            branch: "feat/parent",
            head: "a".repeat(40),
            base: "main",
            mergedAt: "2026-12-05T01:00:00Z",
          },
          {
            number: 22,
            url: "https://github.com/acme/project/pull/22",
            state: "OPEN" as const,
            draft: false,
            branch: "feat/child",
            head: "c".repeat(40),
            base: "main",
            mergedAt: null,
          },
        ],
      },
    }),
    appendStack: async () => {
      appends += 1
      throw new Error("append must not be called after heal")
    },
  }
  const service = new StackWatchService({ repository: fixture.repo, host, directory: "/project" })
  const enrolled = await service.enrollPublished(fixture.row, fixture.result)
  expect(appends).toBe(0)
  expect(enrolled).toMatchObject({ stackNumber: 9 })
  const store = new StackWatchStore(fixture.repo)
  expect(store.readForTarget("/project", fixture.parentID)?.id).toBe(enrolled?.id)
  expect(store.readForTarget("/project", fixture.childID)?.id).toBe(enrolled?.id)
})

test("publication enrollment refuses to append above an unrelated stack top", async () => {
  const fixture = publicationEnrollmentFixture()
  const host = {
    observeStack: async () => ({
      status: "observed" as const,
      snapshot: {
        repository: "github.com/acme/project",
        stackNumber: 9,
        trunk: "main",
        members: [
          {
            number: 21,
            url: "https://github.com/acme/project/pull/21",
            state: "OPEN" as const,
            draft: false,
            branch: "feat/parent",
            head: "a".repeat(40),
            base: "main",
            mergedAt: null,
          },
          {
            number: 23,
            url: "https://github.com/acme/project/pull/23",
            state: "OPEN" as const,
            draft: false,
            branch: "feat/intervening",
            head: "c".repeat(40),
            base: "feat/parent",
            mergedAt: null,
          },
        ],
      },
    }),
    appendStack: async () => {
      throw new Error("append must not be called")
    },
  }
  const service = new StackWatchService({ repository: fixture.repo, host, directory: "/project" })
  await expect(service.enrollPublished(fixture.row, fixture.result)).rejects.toThrow(
    "not the current stack top",
  )
})

test("publication enrollment surfaces a recoverable parent-merged outcome", async () => {
  const fixture = publicationEnrollmentFixture()
  const host = {
    observeStack: async () => ({
      status: "unavailable" as const,
      stage: "stack",
      reason: "No GitHub stack contains this pull request",
    }),
    linkStack: async () => {
      throw new Error("GitHub rejected the deleted parent branch")
    },
  }
  const service = new StackWatchService({ repository: fixture.repo, host, directory: "/project" })
  await expect(service.enrollPublished(fixture.row, fixture.result)).rejects.toThrow(
    "merged or its branch was deleted",
  )
})

test("a bound standalone child is never relinked to its former reviewed parent", async () => {
  const fixture = publicationEnrollmentFixture()
  fixture.repo.atomic((db) =>
    db
      .query(
        "UPDATE code_review_integration_targets SET pull_request_json=? WHERE project_directory=? AND target_id=?",
      )
      .run(
        JSON.stringify({
          id: fixture.result.pullRequestID,
          number: fixture.result.pullRequestNumber,
          url: fixture.result.pullRequestURL,
          title: fixture.result.pullRequestTitle,
        }),
        "/project",
        fixture.childID,
      ),
  )
  const calls: number[] = []
  const service = new StackWatchService({
    repository: fixture.repo,
    directory: "/project",
    host: {
      observeStack: async (input: { pullRequest?: number }) => {
        calls.push(input.pullRequest ?? 0)
        return {
          status: "unavailable" as const,
          stage: "stack",
          reason: "No GitHub stack contains this pull request",
        }
      },
      linkStack: async () => {
        throw new Error("must not relink a standalone child")
      },
    },
  })
  await expect(
    service.enrollPublished(fixture.row, fixture.result, {
      hadBoundPullRequest: true,
      initialLinkPending: false,
    }),
  ).resolves.toBeUndefined()
  expect(calls).toEqual([fixture.result.pullRequestNumber])
})

test("a bound child in another stack is held for reconciliation", async () => {
  const fixture = publicationEnrollmentFixture()
  fixture.repo.atomic((db) =>
    db
      .query(
        "UPDATE code_review_integration_targets SET pull_request_json=? WHERE project_directory=? AND target_id=?",
      )
      .run(
        JSON.stringify({
          id: fixture.result.pullRequestID,
          number: fixture.result.pullRequestNumber,
          url: fixture.result.pullRequestURL,
          title: fixture.result.pullRequestTitle,
        }),
        "/project",
        fixture.childID,
      ),
  )
  const service = new StackWatchService({
    repository: fixture.repo,
    directory: "/project",
    host: {
      observeStack: async () => ({
        status: "observed" as const,
        snapshot: {
          repository: "github.com/acme/project",
          stackNumber: 12,
          trunk: "main",
          members: [
            {
              number: 22,
              url: "https://github.com/acme/project/pull/22",
              state: "OPEN" as const,
              draft: false,
              branch: "feat/child",
              head: "b".repeat(40),
              base: "main",
              mergedAt: null,
            },
          ],
        },
      }),
      linkStack: async () => {
        throw new Error("must not relink a child in another stack")
      },
    },
  })
  const enrolled = await service.enrollPublished(fixture.row, fixture.result, {
    hadBoundPullRequest: true,
    initialLinkPending: false,
  })
  expect(enrolled).toMatchObject({ stackNumber: 12, targetID: fixture.childID })
})
