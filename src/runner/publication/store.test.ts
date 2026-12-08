import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import {
  installPrDelivery,
  PrDeliveryStore,
  publicationRewriteParent,
  type PrDeliveryObservation,
} from "../pr-delivery/store.ts"
import { PrDeliveryService } from "../pr-delivery/service.ts"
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
        remoteHead: "c".repeat(40),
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
  expect(next.publishedCommit).toBe("c".repeat(40))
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

test("publication rechecks its lease after PR reconciliation before invoking the publisher", async () => {
  const repo = repository()
  installPublication(repo)
  new PublicationStore(repo)
  ensureTarget(repo, input(), {
    id: "PR_1",
    number: 1,
    url: "https://github.com/acme/project/pull/1",
  })
  let hostCalls = 0
  const service = new PublicationService({
    repository: repo,
    now: () => 100,
    leaseMs: 1_000,
    host: {
      publish: async () => {
        hostCalls += 1
        throw new Error("must not publish after losing the lease")
      },
    },
    reconcileTaskPR: async () => {
      repo.atomic((db) =>
        db
          .query(
            "UPDATE runner_publications SET lease_owner='replacement' WHERE project_directory=? AND target_id=?",
          )
          .run("/project", target1),
      )
    },
  })
  service.enqueue(input())

  expect(await service.tick()).toBe(1)
  expect(hostCalls).toBe(0)
  expect(
    repo.read((db) =>
      db
        .query<{ state: string; lease_owner: string }, [string]>(
          "SELECT state,lease_owner FROM runner_publications WHERE target_id=?",
        )
        .get(target1),
    ),
  ).toEqual({ state: "publishing", lease_owner: "replacement" })
})

test.each([
  { id: "PR_2", number: 2, url: "https://github.com/acme/project/pull/2" },
  { id: "PR_2", number: 1, url: "https://github.com/acme/project/pull/1" },
  { id: "github:acme/project#1", number: 1, url: "https://github.com/acme/project/pull/1" },
])("publication holds on replacement $id", async (replacement) => {
  const repo = repository()
  installPublication(repo)
  new PublicationStore(repo)
  ensureTarget(repo, input(), {
    id: "PR_1",
    number: 1,
    url: "https://github.com/acme/project/pull/1",
  })
  let hostCalls = 0
  const service = new PublicationService({
    repository: repo,
    now: () => 100,
    host: {
      publish: async () => {
        hostCalls += 1
        throw new Error("must not publish into a replacement PR")
      },
    },
    reconcileTaskPR: async () => {
      repo.atomic((db) =>
        db
          .query(
            "UPDATE code_review_integration_targets SET pull_request_json=? WHERE project_directory=? AND target_id=?",
          )
          .run(
            JSON.stringify({
              ...replacement,
              title: "Replacement",
            }),
            "/project",
            target1,
          ),
      )
    },
  })
  service.enqueue(input())

  expect(await service.tick()).toBe(1)
  expect(hostCalls).toBe(0)
  expect(service.store.read("/project", target1)).toMatchObject({
    state: "queued",
    reason: "The bound pull request changed during publication reconciliation",
  })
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

const rewriteRecoveryModes = [
  "scheduled",
  "explicit",
  "recovery before retarget",
  "reviewed tree recovery before retarget",
  "divergent recovery before retarget",
] as const
test.each(rewriteRecoveryModes)("%s legacy PR rewrite and recovery", async (mode) => {
  let repo = repository()
  let now = 100
  installPublication(repo)
  installPrDelivery(repo)
  const path = paths.at(-1)!
  const oldHead = "a".repeat(40)
  const parentHead = "b".repeat(40)
  const parentMerge = "c".repeat(40)
  const rewrittenHead = "d".repeat(40)
  const baseRevision = "e".repeat(40)
  const pendingHead = "f".repeat(40)
  const parentBranch = "feature/parent"
  const pullRequest = {
    id: "PR_1",
    number: 1,
    url: "https://github.com/acme/project/pull/1",
  }
  const legacy = {
    ...pullRequest,
    id: "github:acme/project#1",
    url: "https://github.com/Acme/Project/pull/1",
  }
  const upgrade = () =>
    repo.atomic((db) =>
      new CodeReviewIntegrationTargetStore(repo).bindPullRequestIn(
        db,
        target1,
        { ...pullRequest, title: "Task" },
        100,
      ),
    )
  const targetInput = input({ reviewedCommit: oldHead, baseBranch: parentBranch })
  new PublicationStore(repo)
  ensureTarget(repo, targetInput, legacy)
  repo.atomic((db) =>
    db
      .query(
        "UPDATE code_review_integration_targets SET base_revision=? WHERE project_directory=? AND target_id=?",
      )
      .run(parentHead, "/project", target1),
  )
  const originalObservation: PrDeliveryObservation = {
    repository: targetInput.repository,
    pullRequestID: pullRequest.id,
    pullRequestNumber: pullRequest.number,
    pullRequestURL: pullRequest.url,
    branch: targetInput.headBranch,
    head: oldHead,
    base: parentBranch,
    baseRevision: parentHead,
    defaultBranch: "main",
    state: "OPEN",
    mergedAt: null,
    authoritative: true,
    stack: {
      repository: targetInput.repository,
      number: 7,
      trunk: "main",
      authoritative: true,
      members: [
        {
          number: 10,
          branch: parentBranch,
          head: parentHead,
          base: "main",
          state: "OPEN",
          mergedAt: null,
        },
        {
          number: pullRequest.number,
          branch: targetInput.headBranch,
          head: oldHead,
          base: parentBranch,
          state: "OPEN",
          mergedAt: null,
        },
      ],
    },
  }
  let currentObservation: PrDeliveryObservation = {
    repository: targetInput.repository,
    pullRequestID: pullRequest.id,
    pullRequestNumber: pullRequest.number,
    pullRequestURL: pullRequest.url,
    branch: targetInput.headBranch,
    head: rewrittenHead,
    base: "main",
    baseRevision,
    defaultBranch: "main",
    state: "OPEN",
    mergedAt: null,
    authoritative: true,
    stack: {
      repository: targetInput.repository,
      number: 7,
      trunk: "main",
      authoritative: true,
      members: [
        {
          number: 10,
          branch: parentBranch,
          head: parentHead,
          base: "main",
          state: "MERGED",
          mergedAt: "2026-12-05T12:00:00Z",
          mergeCommit: parentMerge,
        },
        {
          number: pullRequest.number,
          branch: targetInput.headBranch,
          head: rewrittenHead,
          base: "main",
          state: "OPEN",
          mergedAt: null,
        },
      ],
    },
  }
  const deliveryStore = new PrDeliveryStore(repo)
  deliveryStore.bind({
    projectDirectory: "/project",
    taskID: task1,
    targetID: target1,
    remote: "github",
    repository: targetInput.repository,
    pullRequestID: legacy.id,
    pullRequestNumber: legacy.number,
    pullRequestURL: legacy.url,
    branch: targetInput.headBranch,
    baseBranch: parentBranch,
    baseRevision: parentHead,
    reviewedHead: oldHead,
  })
  deliveryStore.observe("/project", target1, { ...originalObservation, now: 50, nextWakeAt: 100 })
  const publicationStore = new PublicationStore(repo)
  const original = publicationStore.enqueue(
    {
      ...targetInput,
      reviewedCommit: oldHead,
    },
    50,
  )
  const firstClaim = publicationStore.claimDue("publisher-first", 50, 10_000, 1)[0]!
  expect(
    publicationStore.markPublished(
      firstClaim.leaseOwner!,
      firstClaim.id,
      {
        pullRequestID: pullRequest.id,
        pullRequestNumber: pullRequest.number,
        pullRequestURL: pullRequest.url,
        pullRequestTitle: "Task",
      },
      60,
    ),
  ).toBe(true)
  publicationStore.enqueue(
    {
      ...targetInput,
      reviewedCommit: pendingHead,
      baseBranch: parentBranch,
    },
    100,
  )
  expect(
    repo.read((db) =>
      db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM runner_publications WHERE project_directory=? AND target_id=?",
        )
        .get("/project", target1),
    ),
  ).toEqual({ id: original.id })

  const verified: Array<{ reviewedHead: string; parent: string; pendingCommit?: string }> = []
  const reviewedTreeRecovery = mode === "reviewed tree recovery before retarget"
  const divergentRecovery = mode === "divergent recovery before retarget"
  const published: Array<{
    reviewedCommit: string
    expectedRemoteHead?: string | null
    boundPullRequest?: { id: string; number: number; url: string }
  }> = []
  let recoveryAttempt = false
  const createServices = () => {
    const delivery = new PrDeliveryService({
      repository: repo,
      directory: "/project",
      now: () => now,
      host: { observePullRequest: async () => currentObservation },
      verifyRewrite: async (row, observation, parent) => {
        verified.push({
          reviewedHead: row.reviewedHead,
          parent,
          ...(row.pendingCommit && { pendingCommit: row.pendingCommit }),
        })
        expect(observation.head).toBe(rewrittenHead)
        if (
          recoveryAttempt &&
          (reviewedTreeRecovery || divergentRecovery) &&
          row.reviewedHead === oldHead
        )
          throw new Error("The published commit has different files from the reviewed commit")
        if (row.reviewedHead === pendingHead && mode !== "reviewed tree recovery before retarget")
          throw new Error("The rewritten child has different files from the reviewed commit")
      },
    })
    const publisher = new PublicationService({
      repository: repo,
      now: () => now,
      host: {
        publish: async (value) => {
          expect(value.baseBranch).toBe(
            divergentRecovery && recoveryAttempt ? parentBranch : "main",
          )
          if (value.expectedRemoteHead !== rewrittenHead)
            throw new Error("The remote branch moved since its reviewed head")
          published.push({
            reviewedCommit: value.reviewedCommit,
            expectedRemoteHead: value.expectedRemoteHead,
            boundPullRequest: value.boundPullRequest,
          })
          if (published.length === 2 && currentObservation.stack) {
            currentObservation = {
              ...currentObservation,
              head: pendingHead,
              stack: {
                ...currentObservation.stack,
                members: currentObservation.stack.members.map((member) =>
                  member.number === pullRequest.number ? { ...member, head: pendingHead } : member,
                ),
              },
            }
          }
          return {
            pullRequestID: pullRequest.id,
            pullRequestNumber: pullRequest.number,
            pullRequestURL: pullRequest.url,
            pullRequestTitle: "Task",
          }
        },
      },
      reconcileTaskPR: async (id) => {
        if (mode !== "scheduled" && published.length === 0) upgrade()
        await delivery.reconcileTaskPR(id, undefined, "publication")
      },
    })
    return { delivery, publisher }
  }
  let services = createServices()
  if (mode === "scheduled") {
    upgrade()
    const differentPR = deliveryStore.observe(
      "/project",
      target1,
      { ...currentObservation, pullRequestID: "PR_replacement", now: 99, nextWakeAt: 100 },
      undefined,
      true,
    )
    expect(differentPR).toMatchObject({
      state: "reconcile",
      reviewedHead: oldHead,
      expectedBaseBranch: parentBranch,
    })
    expect(await services.delivery.tick()).toBe(1)
    expect(deliveryStore.read("/project", target1)).toMatchObject({
      state: "stacked",
      reviewedHead: rewrittenHead,
    })
  }
  expect(await services.publisher.tick()).toBe(1)
  expect(published[0]).toEqual({
    reviewedCommit: pendingHead,
    expectedRemoteHead: rewrittenHead,
    boundPullRequest: pullRequest,
  })
  expect(services.publisher.store.read("/project", target1)).toMatchObject({
    state: "published",
    reviewedCommit: pendingHead,
  })
  expect(deliveryStore.read("/project", target1)).toMatchObject({
    pullRequestID: pullRequest.id,
    pullRequestURL: pullRequest.url,
  })
  expect(
    publicationRewriteParent(
      new PrDeliveryStore(repo).read("/project", target1)!,
      currentObservation,
      oldHead,
    ),
  ).toEqual({ number: 10, branch: parentBranch, commit: parentMerge })
  expect(
    publicationRewriteParent(
      new PrDeliveryStore(repo).read("/project", target1)!,
      {
        ...currentObservation,
        stack: {
          ...currentObservation.stack!,
          members: [originalObservation.stack!.members[0]!, currentObservation.stack!.members[1]!],
        },
      },
      oldHead,
    ),
  ).toBeUndefined()
  await services.delivery.stop()
  await services.publisher.stop()

  const recoveryBeforeRetarget = mode.includes("before retarget")
  const recoveryBase = recoveryBeforeRetarget ? parentBranch : "main"
  const recoveryRevision = recoveryBeforeRetarget ? parentHead : baseRevision
  repo.atomic((db) => {
    db.query(
      `UPDATE runner_publications SET state='queued',published_commit=?,base_branch=?,
           attempts=0,next_attempt_at=100,last_error=NULL,lease_owner=NULL,lease_expires_at=NULL
         WHERE project_directory=? AND target_id=?`,
    ).run(oldHead, recoveryBase, "/project", target1)
    db.query(
      "UPDATE code_review_integration_targets SET observed_head=?,base_branch=?,base_revision=? WHERE project_directory=? AND target_id=?",
    ).run(pendingHead, recoveryBase, recoveryRevision, "/project", target1)
  })
  if (recoveryBase === parentBranch) {
    repo.atomic((db) =>
      db
        .query(
          "UPDATE runner_pr_deliveries SET expected_base_branch=?,expected_base_revision=? WHERE project_directory=? AND target_id=?",
        )
        .run(recoveryBase, recoveryRevision, "/project", target1),
    )
  }
  deliveryStore.bind({
    projectDirectory: "/project",
    taskID: task1,
    targetID: target1,
    remote: "github",
    repository: targetInput.repository,
    pullRequestID: pullRequest.id,
    pullRequestNumber: pullRequest.number,
    pullRequestURL: pullRequest.url,
    branch: targetInput.headBranch,
    baseBranch: recoveryBase,
    baseRevision: recoveryRevision,
    reviewedHead: pendingHead,
  })
  expect(new PrDeliveryStore(repo).read("/project", target1)).toMatchObject({
    reviewedHead: pendingHead,
  })
  expect(
    repo.read((db) =>
      db
        .query<{ observed_head: string }, [string, string]>(
          "SELECT observed_head FROM code_review_integration_targets WHERE project_directory=? AND target_id=?",
        )
        .get("/project", target1),
    ),
  ).toEqual({ observed_head: pendingHead })
  repo.close()
  repositories.splice(repositories.indexOf(repo), 1)
  repo = new TaskRepository(path, "/project")
  repositories.push(repo)
  installPublication(repo)
  installPrDelivery(repo)

  services = createServices()
  recoveryAttempt = true
  expect(await services.publisher.tick()).toBe(1)
  expect(services.publisher.store.read("/project", target1)).toMatchObject(
    divergentRecovery
      ? { state: "queued", reviewedCommit: pendingHead, attempts: 1 }
      : { state: "published", reviewedCommit: pendingHead },
  )
  expect(verified).toEqual([
    { reviewedHead: oldHead, parent: parentMerge },
    { reviewedHead: oldHead, parent: parentMerge, pendingCommit: pendingHead },
    ...(reviewedTreeRecovery || divergentRecovery
      ? [{ reviewedHead: pendingHead, parent: parentMerge }]
      : []),
  ])
  const expectedPublication = {
    reviewedCommit: pendingHead,
    expectedRemoteHead: rewrittenHead,
    boundPullRequest: pullRequest,
  }
  expect(published).toEqual(
    divergentRecovery ? [expectedPublication] : [expectedPublication, expectedPublication],
  )
  const extraExpectedVerifications: Array<{
    reviewedHead: string
    parent: string
    pendingCommit?: string
  }> = []
  if (divergentRecovery) {
    const failed = new PrDeliveryStore(repo).read("/project", target1)!
    const advanceToNextRetry = () => {
      const nextAttemptAt = services.publisher.store.read("/project", target1)?.nextAttemptAt
      if (nextAttemptAt === null || nextAttemptAt === undefined)
        throw new Error("The failed publication has no scheduled retry")
      now = nextAttemptAt
    }
    const unchangedFailureCount = verified.length
    advanceToNextRetry()
    expect(await services.publisher.tick()).toBe(1)
    expect(verified).toHaveLength(unchangedFailureCount)
    expect(services.publisher.store.read("/project", target1)).toMatchObject({
      state: "queued",
      attempts: 2,
      reason: "The remote branch moved since its reviewed head",
    })
    expect(new PrDeliveryStore(repo).read("/project", target1)).toMatchObject({
      state: "reconcile",
      currentHead: rewrittenHead,
      observation: { rewriteFailure: failed.observation?.rewriteFailure },
    })
    expect(published).toEqual([expectedPublication])

    currentObservation = { ...currentObservation, baseRevision: "1".repeat(40) }
    advanceToNextRetry()
    expect(await services.publisher.tick()).toBe(1)
    extraExpectedVerifications.push(
      { reviewedHead: oldHead, parent: parentMerge, pendingCommit: pendingHead },
      { reviewedHead: pendingHead, parent: parentMerge },
    )
    expect(verified).toHaveLength(unchangedFailureCount + 2)

    const changedFailureCount = verified.length
    await services.delivery.reconcileTaskPR(target1)
    extraExpectedVerifications.push(
      { reviewedHead: oldHead, parent: parentMerge, pendingCommit: pendingHead },
      { reviewedHead: pendingHead, parent: parentMerge },
    )
    expect(verified).toHaveLength(changedFailureCount + 2)
    expect(new PrDeliveryStore(repo).read("/project", target1)).toMatchObject({
      state: "reconcile",
      currentHead: rewrittenHead,
      observation: { rewriteFailure: failed.observation?.rewriteFailure },
    })
    expect(published).toEqual([expectedPublication])
  }
  expect(new PrDeliveryStore(repo).read("/project", target1)).toMatchObject(
    divergentRecovery
      ? {
          pullRequestID: pullRequest.id,
          pullRequestNumber: pullRequest.number,
          pullRequestURL: pullRequest.url,
          reviewedHead: pendingHead,
          currentHead: rewrittenHead,
          observation: {
            rewriteFailure: {
              reason:
                "Architect review required. The rewritten child has different files from the reviewed commit",
            },
          },
        }
      : {
          pullRequestID: pullRequest.id,
          pullRequestNumber: pullRequest.number,
          pullRequestURL: pullRequest.url,
          reviewedHead: pendingHead,
          currentHead: pendingHead,
        },
  )
  if (divergentRecovery) {
    const initial = [
      { reviewedHead: oldHead, parent: parentMerge },
      { reviewedHead: oldHead, parent: parentMerge, pendingCommit: pendingHead },
      { reviewedHead: pendingHead, parent: parentMerge },
    ]
    expect(verified).toEqual([...initial, ...extraExpectedVerifications])
  }
  await services.delivery.stop()
  await services.publisher.stop()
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
