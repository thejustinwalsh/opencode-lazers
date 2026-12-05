import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import {
  installPublication,
  PublicationStore,
  readPublicationIn,
  type PublicationInput,
} from "./store.ts"
import { PublicationService } from "./service.ts"

const paths: string[] = []
const repositories: TaskRepository[] = []
const task1 = "11111111-1111-4111-8111-111111111111"
const task2 = "22222222-2222-4222-8222-222222222222"
const target1 = "33333333-3333-4333-8333-333333333333"
const target2 = "44444444-4444-4444-8444-444444444444"

function repository() {
  const path = join(mkdtempSync(join(tmpdir(), "lazers-publication-")), "tasks.sqlite")
  paths.push(path)
  const value = new TaskRepository(path, "/project")
  repositories.push(value)
  return value
}

function input(overrides: Partial<PublicationInput> = {}): PublicationInput {
  return {
    projectDirectory: "/project",
    taskID: task1,
    targetID: target1,
    reviewedCommit: "a".repeat(40),
    remote: "github",
    repository: "github.com/acme/project",
    headBranch: "feature/task-1",
    baseBranch: "main",
    ...overrides,
  }
}

function ensureTarget(
  repo: TaskRepository,
  value: PublicationInput,
  pullRequest?: { id: string; number: number; url: string },
) {
  repo.atomic((db) => {
    const existing = db
      .query<{ target_id: string }, [string, string]>(
        "SELECT target_id FROM code_review_integration_targets WHERE project_directory=? AND target_id=?",
      )
      .get("/project", value.targetID)
    if (existing) return
    db.query(
      `INSERT INTO code_review_integration_targets(
        project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,repository,
        landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "/project",
      value.targetID,
      "project",
      value.headBranch,
      value.baseBranch,
      value.reviewedCommit,
      value.remote,
      value.repository,
      value.taskID,
      "manual",
      "independent",
      pullRequest ? JSON.stringify({ ...pullRequest, title: "Task" }) : null,
      value.reviewedCommit,
      0,
      0,
    )
    db.query(
      `INSERT INTO code_review_integration_target_tasks(project_directory,target_id,task_id,ordinal)
       VALUES(?,?,?,?)`,
    ).run("/project", value.targetID, value.taskID, 0)
  })
}

afterEach(() => {
  for (const value of repositories.splice(0)) value.close()
  for (const path of paths.splice(0))
    rmSync(path.replace(/\/tasks\.sqlite$/, ""), { recursive: true, force: true })
})

test("publication enqueue is idempotent and replaces a newer accepted commit", () => {
  const repo = repository()
  const store = new PublicationStore(repo)
  installPublication(repo)
  ensureTarget(repo, input())
  const first = store.enqueue(input(), 100)
  expect(store.enqueue(input(), 200)).toMatchObject({ id: first.id, nextAttemptAt: 100 })
  expect(store.enqueue(input({ reviewedCommit: "b".repeat(40) }), 300)).toMatchObject({
    id: first.id,
    reviewedCommit: "b".repeat(40),
    state: "queued",
  })
  expect(store.read("/project", target1)).toMatchObject({
    state: "queued",
    reviewedCommit: "b".repeat(40),
    nextAttemptAt: 300,
  })
  expect(() => store.enqueue(input({ baseBranch: "unrelated" }), 400)).toThrow(
    "different baseBranch",
  )
})

test("publication follows the current healed target base for a newer reviewed commit", () => {
  const repo = repository()
  const store = new PublicationStore(repo)
  installPublication(repo)
  ensureTarget(repo, input())
  const first = store.enqueue(input(), 100)
  repo.atomic((db) => {
    db.query(
      "UPDATE code_review_integration_targets SET base_branch=? WHERE project_directory=? AND target_id=?",
    ).run("release", "/project", target1)
  })
  const healed = store.enqueue(
    input({ reviewedCommit: "b".repeat(40), baseBranch: "release" }),
    200,
  )
  expect(healed).toMatchObject({
    id: first.id,
    reviewedCommit: "b".repeat(40),
    baseBranch: "release",
    state: "queued",
  })
  const sameCommit = store.enqueue(
    input({ reviewedCommit: "b".repeat(40), baseBranch: "release" }),
    300,
  )
  expect(sameCommit).toMatchObject({
    id: first.id,
    reviewedCommit: "b".repeat(40),
    baseBranch: "release",
  })
  expect(sameCommit.nextAttemptAt).toBe(200)
})

test("publication claim uses exclusive per-attempt leases and survives lease expiry", () => {
  const repo = repository()
  const store = new PublicationStore(repo)
  installPublication(repo)
  store.enqueue(input(), 100)
  const second = input({ taskID: task2, targetID: target2, headBranch: "feature/task-2" })
  store.enqueue(second, 100)
  const first = store.claimDue("scheduler-a", 100, 10, 2)
  expect(first).toHaveLength(2)
  expect(new Set(first.map((row) => row.leaseOwner)).size).toBe(2)
  expect(store.claimDue("scheduler-b", 100, 10, 2)).toHaveLength(0)
  expect(store.claimDue("scheduler-b", 110, 10, 2)).toHaveLength(2)
})

test("a newer local acceptance replaces the queued commit without replacing the target PR", () => {
  const repo = repository()
  const store = new PublicationStore(repo)
  installPublication(repo)
  ensureTarget(repo, input())
  const first = store.enqueue(input(), 100)
  const claimed = store.claimDue("scheduler-a", 100, 1_000, 1)[0]!
  expect(
    store.markPublished(
      claimed.leaseOwner!,
      claimed.id,
      {
        pullRequestID: "pr-1",
        pullRequestNumber: 1,
        pullRequestURL: "https://github.com/acme/project/pull/1",
        pullRequestTitle: "Task 1",
      },
      200,
    ),
  ).toBe(true)
  const replaced = store.enqueue(input({ reviewedCommit: "b".repeat(40) }), 300)
  expect(replaced.id).toBe(first.id)
  expect(replaced.state).toBe("queued")
  const next = store.claimDue("scheduler-b", 300, 1_000, 1)[0]!
  expect(next.reviewedCommit).toBe("b".repeat(40))
  expect(
    store.markPublished(
      claimed.leaseOwner!,
      claimed.id,
      {
        pullRequestID: "pr-stale",
        pullRequestNumber: 2,
        pullRequestURL: "https://github.com/acme/project/pull/2",
        pullRequestTitle: "Stale",
      },
      301,
    ),
  ).toBe(false)
})

test("service publishes claimed rows in parallel and records a restart-safe result", async () => {
  const repo = repository()
  const published: string[] = []
  const service = new PublicationService({
    repository: repo,
    now: () => 100,
    owner: "scheduler-a",
    host: {
      publish: async (value) => {
        published.push(value.targetID)
        return {
          pullRequestID: `pr-${value.targetID}`,
          pullRequestNumber: published.length,
          pullRequestURL: `https://github.com/acme/project/pull/${published.length}`,
          pullRequestTitle: value.targetID,
        }
      },
    },
  })
  installPublication(repo)
  ensureTarget(repo, input())
  const second = input({ taskID: task2, targetID: target2, headBranch: "feature/task-2" })
  ensureTarget(repo, second)
  service.enqueue(input())
  service.enqueue(second)
  expect(await service.tick()).toBe(2)
  expect(published.sort()).toEqual([target1, target2])
  expect(service.store.read("/project", target1)?.state).toBe("published")
  expect(service.store.read("/project", target2)?.state).toBe("published")
  expect(
    await new PublicationService({
      repository: repo,
      now: () => 100,
      host: {
        publish: async () => {
          throw new Error("unreachable")
        },
      },
    }).tick(),
  ).toBe(0)
})

test("a failed stack enrollment retries the same publication before acknowledging it", async () => {
  const repo = repository()
  let now = 100
  let published = 0
  let enrollmentAttempts = 0
  const boundPullRequests: unknown[] = []
  const events: string[] = []
  const service = new PublicationService({
    repository: repo,
    now: () => now,
    owner: "scheduler-stack-enrollment",
    host: {
      publish: async (value) => {
        published += 1
        events.push("publish")
        boundPullRequests.push(value.boundPullRequest)
        return {
          pullRequestID: "pr-stack-child",
          pullRequestNumber: 22,
          pullRequestURL: "https://github.com/acme/project/pull/22",
          pullRequestTitle: "Child",
        }
      },
    },
    reconcileTaskPR: async () => {
      events.push("reconcile")
    },
    onPublished: async () => {
      enrollmentAttempts += 1
      if (enrollmentAttempts === 1) throw new Error("parent stack unavailable")
    },
  })
  installPublication(repo)
  ensureTarget(repo, input())
  service.enqueue(input())
  await service.tick()
  expect(published).toBe(1)
  expect(enrollmentAttempts).toBe(1)
  expect(boundPullRequests).toEqual([undefined])
  expect(service.store.read("/project", target1)).toMatchObject({
    state: "queued",
    attempts: 1,
  })
  now += 1_000
  await service.tick()
  expect(published).toBe(2)
  expect(enrollmentAttempts).toBe(2)
  expect(boundPullRequests[1]).toEqual({
    id: "pr-stack-child",
    number: 22,
    url: "https://github.com/acme/project/pull/22",
  })
  expect(events).toEqual(["publish", "reconcile", "publish", "reconcile"])
  expect(service.store.read("/project", target1)?.state).toBe("published")
})

test("the task-visible read stays compact and does not expose the lease", () => {
  const repo = repository()
  const store = new PublicationStore(repo)
  installPublication(repo)
  const row = store.enqueue(input(), 100)
  expect(repo.read((db) => readPublicationIn(db, "/project", row.targetID))).toEqual({
    targetID: target1,
    state: "queued",
    reviewedCommit: "a".repeat(40),
    attempts: 0,
    reason: null,
    nextAttemptAt: 100,
  })
})

test("a failed publication keeps a bounded wake and retries after the backoff", async () => {
  const repo = repository()
  let now = 100
  let failures = 1
  const service = new PublicationService({
    repository: repo,
    now: () => now,
    owner: "scheduler-retry",
    host: {
      publish: async (value) => {
        if (failures-- > 0) throw new Error("temporary host timeout")
        return {
          pullRequestID: "pr-1",
          pullRequestNumber: 1,
          pullRequestURL: "https://github.com/acme/project/pull/1",
          pullRequestTitle: value.targetID,
        }
      },
    },
  })
  installPublication(repo)
  ensureTarget(repo, input())
  service.enqueue(input())
  expect(await service.tick()).toBe(1)
  expect(service.store.read("/project", target1)).toMatchObject({
    state: "queued",
    attempts: 1,
    reason: "temporary host timeout",
    nextAttemptAt: 1_100,
  })
  now = 1_100
  expect(await service.tick()).toBe(1)
  expect(service.store.read("/project", target1)?.state).toBe("published")
})

test("publication reads a prebound pull request from the target at publish time", async () => {
  const repo = repository()
  installPublication(repo)
  let bound: unknown
  const service = new PublicationService({
    repository: repo,
    now: () => 100,
    host: {
      publish: async (value) => {
        bound = value.boundPullRequest
        return {
          pullRequestID: "PR_1",
          pullRequestNumber: 1,
          pullRequestURL: "https://github.com/acme/project/pull/1",
          pullRequestTitle: "Task 1",
        }
      },
    },
  })
  ensureTarget(repo, input(), {
    id: "PR_1",
    number: 1,
    url: "https://github.com/acme/project/pull/1",
  })
  service.enqueue(input())
  await service.tick()
  expect(bound).toEqual({
    id: "PR_1",
    number: 1,
    url: "https://github.com/acme/project/pull/1",
  })
})

test("idle publication scheduling wakes at startup and at the next durable due time", async () => {
  const repo = repository()
  const wakes: number[] = []
  const service = new PublicationService({
    repository: repo,
    now: () => 100,
    wake: (at) => wakes.push(at),
    host: {
      publish: async () => {
        throw new Error("unreachable")
      },
    },
  })
  installPublication(repo)
  service.store.enqueue(input(), 1_000)
  expect(await service.tick()).toBe(0)
  expect(wakes).toContain(100)
  expect(wakes).toContain(1_000)
})
