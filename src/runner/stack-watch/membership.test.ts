import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import type { PrDeliveryRow } from "../pr-delivery/store.ts"
import { installStackWatchSchema, StackWatchStore } from "./store.ts"
import { stackWatchMembershipChange } from "./membership.ts"

const roots: string[] = []
const repositories: TaskRepository[] = []

function setup() {
  const root = mkdtempSync(join(tmpdir(), "lazers-stack-membership-"))
  roots.push(root)
  const repository = new TaskRepository(join(root, "tasks.sqlite"), "/project")
  repository.installSchema(
    "stack-membership-test",
    2,
    ["runner_stack_watches", "runner_stack_watch_members"],
    installStackWatchSchema,
  )
  repositories.push(repository)
  return repository
}

function delivery(overrides: Partial<PrDeliveryRow>): PrDeliveryRow {
  return {
    id: "delivery",
    projectDirectory: "/project",
    taskID: "task",
    targetID: "target",
    remote: "github",
    repository: "github.com/acme/project",
    pullRequestID: "pr-21",
    pullRequestNumber: 21,
    pullRequestURL: "https://github.com/acme/project/pull/21",
    branch: "feat/task",
    destinationBaseBranch: "main",
    destinationBaseRevision: "a".repeat(40),
    expectedBaseBranch: "main",
    expectedBaseRevision: "a".repeat(40),
    reviewedHead: "b".repeat(40),
    state: "stacked",
    stackStatus: "stacked",
    reason: null,
    nextWakeAt: null,
    currentStackNumber: 1,
    currentStackMembers: [21],
    currentBelowPullRequest: null,
    currentAbovePullRequest: null,
    lastStackNumber: null,
    lastStackMembers: null,
    lastBelowPullRequest: null,
    lastAbovePullRequest: null,
    currentBaseBranch: "main",
    currentBaseRevision: "a".repeat(40),
    currentHead: "b".repeat(40),
    currentMergedAt: null,
    currentMergeCommit: null,
    lastObservedAt: 1,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function enroll(store: StackWatchStore, stackNumber: number) {
  return store.enroll(
    {
      projectDirectory: "/project",
      taskID: "task",
      targetID: "target",
      pullRequestNumber: 21,
      remote: "github",
      repository: "github.com/acme/project",
      stackNumber,
    },
    1,
  )
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("initial stacked observation attaches a task with no existing watch", () => {
  const repository = setup()
  const store = new StackWatchStore(repository)
  const after = delivery({ currentStackNumber: 2, stackStatus: "stacked", state: "stacked" })
  const change = stackWatchMembershipChange(null, after)
  expect(change).toEqual({ kind: "attach", nextStackNumber: 2 })
  expect(
    store.synchronizeMembership({
      projectDirectory: "/project",
      targetID: "target",
      taskID: "task",
      remote: "github",
      repository: "github.com/acme/project",
      pullRequestNumber: 21,
      change,
      now: 2,
    }),
  ).toBe(true)
  expect(store.readForTarget("/project", "target")).toMatchObject({ stackNumber: 2 })
})

test("standalone detach removes the old task mapping and retires a quiet watch", () => {
  const repository = setup()
  const store = new StackWatchStore(repository)
  const old = enroll(store, 1)
  const before = delivery({ currentStackNumber: 1, state: "stacked" })
  const after = delivery({
    currentStackNumber: null,
    lastStackNumber: 1,
    stackStatus: "standalone",
    state: "standalone",
  })
  const change = stackWatchMembershipChange(before.currentStackNumber, after)
  expect(change).toEqual({ kind: "detach", previousStackNumber: 1 })
  expect(
    store.synchronizeMembership({
      projectDirectory: "/project",
      targetID: "target",
      taskID: "task",
      remote: "github",
      repository: "github.com/acme/project",
      pullRequestNumber: 21,
      change,
      now: 2,
    }),
  ).toBe(true)
  expect(store.readForTarget("/project", "target")).toBeUndefined()
  expect(store.read("/project", "github.com/acme/project", old.stackNumber)).toBeUndefined()
})

test("external stack move rebinds the task and leaves the old watch quiet", () => {
  const repository = setup()
  const store = new StackWatchStore(repository)
  enroll(store, 1)
  const before = delivery({ currentStackNumber: 1, state: "stacked" })
  const after = delivery({
    currentStackNumber: 2,
    lastStackNumber: 1,
    stackStatus: "stacked",
    state: "stacked",
  })
  const change = stackWatchMembershipChange(before.currentStackNumber, after)
  expect(change).toEqual({ kind: "rebind", previousStackNumber: 1, nextStackNumber: 2 })
  expect(
    store.synchronizeMembership({
      projectDirectory: "/project",
      targetID: "target",
      taskID: "task",
      remote: "github",
      repository: "github.com/acme/project",
      pullRequestNumber: 21,
      change,
      now: 2,
    }),
  ).toBe(true)
  expect(store.readForTarget("/project", "target")).toMatchObject({
    stackNumber: 2,
    state: "queued",
  })
  expect(store.read("/project", "github.com/acme/project", 1)).toBeUndefined()
  const moved = store.readForTarget("/project", "target")!
  expect(
    store.synchronizeMembership({
      projectDirectory: "/project",
      targetID: "target",
      taskID: "task",
      remote: "github",
      repository: "github.com/acme/project",
      pullRequestNumber: 21,
      change: stackWatchMembershipChange(2, delivery({ currentStackNumber: 2 })),
      now: 3,
    }),
  ).toBe(false)
  expect(store.readForTarget("/project", "target")?.updatedAt).toBe(moved.updatedAt)
})

test("detaching does not discard an unresolved merge claim owned by the old watch", () => {
  const repository = setup()
  const store = new StackWatchStore(repository)
  enroll(store, 1)
  repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_stack_merge_claims(
        project_directory,repository,stack_number,target_id,state,selection,
        selected_through,selected_trunk,members_json,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "/project",
      "github.com/acme/project",
      1,
      "target",
      "pending",
      "top",
      21,
      "main",
      JSON.stringify([
        { number: 21, branch: "feat/task", head: "b".repeat(40), base: "main", predecessor: null },
      ]),
      1,
      1,
    )
  })
  const change = stackWatchMembershipChange(
    1,
    delivery({
      currentStackNumber: null,
      lastStackNumber: 1,
      stackStatus: "standalone",
      state: "standalone",
    }),
  )
  store.synchronizeMembership({
    projectDirectory: "/project",
    targetID: "target",
    taskID: "task",
    remote: "github",
    repository: "github.com/acme/project",
    pullRequestNumber: 21,
    change,
    now: 2,
  })
  expect(store.readForTarget("/project", "target")).toBeUndefined()
  expect(store.read("/project", "github.com/acme/project", 1)).toMatchObject({ stackNumber: 1 })
  expect(store.readMergeClaim("/project", "target")).toMatchObject({ state: "pending" })
})
