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
    1,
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
  const members = [{ number: 81, branch: "feat/claim", head: "a".repeat(40) }]
  const selection = { mode: "through" as const, through: 81, members }
  store.select("/project", "target-claim", selection, 1_000)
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
  store.clearSelection("/project", "target-claim", true, 2_003)
  store.select(
    "/project",
    "target-claim",
    {
      mode: "through",
      through: 81,
      members: [{ number: 81, branch: "feat/claim", head: "b".repeat(40) }],
    },
    2_004,
  )
  expect(() =>
    store.claimMerge("/project", "target-claim", selection, "session-b", 2_005, 100),
  ).toThrow("changed the merge selection")
  const changed = {
    ...selection,
    members: [{ number: 81, branch: "feat/claim", head: "b".repeat(40) }],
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
        members: [{ number: 81, branch: "feat/claim", head: "b".repeat(40) }],
      },
      "session-b",
      2_006,
      100,
    ),
  ).not.toThrow()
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
