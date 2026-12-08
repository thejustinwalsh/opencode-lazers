import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { installPublication, PublicationStore } from "../publication/store.ts"
import {
  installPrDelivery,
  installPrDeliverySchema,
  PrDeliveryStore,
  type PrDeliveryInput,
  type PrDeliveryObservation,
} from "./store.ts"
import { replanTaskPR } from "./replan.ts"
import { claimPrDelivery } from "./lease.ts"

const roots: string[] = []
const repos: TaskRepository[] = []
const projectDirectory = "/project"
const taskID = "11111111-1111-4111-8111-111111111111"
const targetID = "22222222-2222-4222-8222-222222222222"
const commit = (digit: string) => digit.repeat(40)

function repository() {
  const root = mkdtempSync(join(tmpdir(), "lazers-pr-delivery-"))
  roots.push(root)
  const repo = new TaskRepository(join(root, "tasks.sqlite"), projectDirectory)
  repos.push(repo)
  repo.atomic((db) =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS code_review_integration_targets (
      project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
      branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
      remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
      pull_request_json TEXT,observed_head TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_directory,target_id)
    );
    CREATE TABLE IF NOT EXISTS code_review_integration_target_tasks (
      project_directory TEXT NOT NULL,target_id TEXT NOT NULL,task_id TEXT NOT NULL,ordinal INTEGER NOT NULL
    );
  `),
  )
  installPublication(repo)
  installPrDelivery(repo)
  return repo
}

function input(overrides: Partial<PrDeliveryInput> = {}): PrDeliveryInput {
  return {
    projectDirectory,
    taskID,
    targetID,
    remote: "github",
    repository: "github.com/acme/project",
    pullRequestID: "PR_kwDO123",
    pullRequestNumber: 12,
    pullRequestURL: "https://github.com/acme/project/pull/12",
    branch: "feature/task",
    baseBranch: "main",
    baseRevision: commit("a"),
    reviewedHead: commit("b"),
    ...overrides,
  }
}

function target(repo: TaskRepository, value = input()) {
  repo.atomic((db) => {
    db.query(
      `INSERT INTO code_review_integration_targets(
        project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,repository,
        landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      projectDirectory,
      targetID,
      "project",
      value.branch,
      value.baseBranch,
      value.baseRevision,
      value.remote,
      value.repository,
      taskID,
      "manual",
      "independent",
      JSON.stringify({
        id: value.pullRequestID,
        number: value.pullRequestNumber,
        url: value.pullRequestURL,
        title: "Task PR",
      }),
      value.reviewedHead,
      1,
      1,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      projectDirectory,
      targetID,
      taskID,
      0,
    )
  })
}

function observation(overrides: Partial<PrDeliveryObservation> = {}): PrDeliveryObservation {
  return {
    repository: "github.com/acme/project",
    pullRequestNumber: 12,
    pullRequestURL: "https://github.com/acme/project/pull/12",
    branch: "feature/task",
    head: commit("b"),
    base: "main",
    baseRevision: commit("a"),
    state: "OPEN",
    mergedAt: null,
    authoritative: true,
    ...overrides,
  }
}

afterEach(() => {
  for (const repo of repos.splice(0)) repo.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("delivery keeps a durable stack snapshot and moves the prior snapshot to last on change", () => {
  const repo = repository()
  target(repo)
  const store = new PrDeliveryStore(repo)
  store.bind(input())
  store.observe(projectDirectory, targetID, observation())
  const stacked = [
    {
      number: 11,
      branch: "feature/base",
      head: commit("c"),
      base: "main",
      state: "MERGED" as const,
      mergedAt: "2026-12-05T12:00:00Z",
    },
    {
      number: 12,
      branch: "feature/task",
      head: commit("b"),
      base: "main",
      baseRevision: commit("d"),
      state: "OPEN" as const,
      mergedAt: null,
    },
  ]
  const first = store.observe(
    projectDirectory,
    targetID,
    observation({
      stack: { number: 42, repository: "github.com/acme/project", trunk: "main", members: stacked },
    }),
  )
  expect(first).toMatchObject({
    state: "stacked",
    currentStackNumber: 42,
    currentBelowPullRequest: 11,
  })
  const second = store.observe(
    projectDirectory,
    targetID,
    observation({
      stack: {
        number: 42,
        repository: "github.com/acme/project",
        trunk: "main",
        members: [
          stacked[0]!,
          { ...stacked[1]!, baseRevision: commit("e") },
          {
            number: 13,
            branch: "feature/top",
            head: commit("f"),
            base: "feature/task",
            state: "OPEN",
            mergedAt: null,
          },
        ],
      },
    }),
  )
  expect(second).toMatchObject({
    currentAbovePullRequest: 13,
    lastStackNumber: 42,
    lastStackMembers: [11, 12],
  })
})

test("delivery holds an unrelated destination and does not mutate the authorized target", () => {
  const repo = repository()
  target(repo)
  const store = new PrDeliveryStore(repo)
  store.bind(input())
  const row = store.observe(
    projectDirectory,
    targetID,
    observation({
      base: "release",
      baseRevision: commit("d"),
      stack: {
        number: 42,
        repository: "github.com/acme/project",
        trunk: "main",
        members: [
          {
            number: 12,
            branch: "feature/task",
            head: commit("b"),
            base: "release",
            state: "OPEN",
            mergedAt: null,
          },
        ],
      },
    }),
  )
  expect(row).toMatchObject({ state: "reconcile", reason: "PR #12 targets an unrelated base" })
  expect(
    repo.read((db) =>
      db
        .query<{ base_branch: string }, [string, string]>(
          "SELECT base_branch FROM code_review_integration_targets WHERE project_directory=? AND target_id=?",
        )
        .get(projectDirectory, targetID),
    ),
  ).toEqual({ base_branch: "main" })
})

test("delivery does not autopromote a PR split out of its approved stack", () => {
  const repo = repository()
  target(repo)
  const store = new PrDeliveryStore(repo)
  store.bind(input())
  store.observe(
    projectDirectory,
    targetID,
    observation({
      stack: {
        number: 7,
        repository: "github.com/acme/project",
        trunk: "main",
        members: [
          {
            number: 12,
            branch: "feature/task",
            head: commit("b"),
            base: "main",
            state: "OPEN",
            mergedAt: null,
          },
        ],
      },
    }),
  )
  const row = store.observe(
    projectDirectory,
    targetID,
    observation({
      base: "release",
      baseRevision: commit("d"),
      stackStatus: "standalone",
    }),
  )
  expect(row).toMatchObject({ state: "reconcile", currentBaseBranch: "release" })
  expect(row.nextWakeAt).toBeGreaterThan(0)
})

test("delivery makes an uncontained merge actionable instead of treating it as delivered", () => {
  const repo = repository()
  target(repo)
  const store = new PrDeliveryStore(repo)
  store.bind(input())
  const row = store.observe(
    projectDirectory,
    targetID,
    observation({
      state: "MERGED",
      base: "release",
      mergedAt: "2026-12-05T12:00:00Z",
      mergeCommit: commit("e"),
    }),
  )
  expect(row.state).toBe("reconcile")
  expect(row.reason).toContain("unauthorized destination")
  const unknown = store.observe(
    projectDirectory,
    targetID,
    observation({
      state: "MERGED",
      mergedAt: "2026-12-05T12:00:00Z",
      mergeCommit: commit("e"),
      containment: { status: "not-required" },
    }),
  )
  expect(unknown.state).toBe("reconcile")
  expect(unknown.reason).toContain("verified containment")
})

test("delivery does not accept a merged PR in an unrelated base even when the commit is contained", () => {
  const repo = repository()
  target(repo)
  const store = new PrDeliveryStore(repo)
  store.bind(input())
  const row = store.observe(
    projectDirectory,
    targetID,
    observation({
      state: "MERGED",
      base: "release",
      mergedAt: "2026-12-05T12:00:00Z",
      mergeCommit: commit("e"),
      containment: {
        status: "checked",
        contained: true,
        compareStatus: "ahead",
        aheadBy: 0,
        behindBy: 0,
        mergeCommit: commit("e"),
        defaultBranch: "main",
      },
    }),
  )
  expect(row.state).toBe("reconcile")
  expect(row.reason).toContain("unauthorized destination")
})

test("delivery accepts a merged intermediate-base PR after its stack disappears when containment is verified", () => {
  const repo = repository()
  const original = input({ baseBranch: "feature/base" })
  target(repo, original)
  const store = new PrDeliveryStore(repo)
  store.bind(original)
  store.observe(
    projectDirectory,
    targetID,
    observation({
      base: "feature/base",
      stack: {
        number: 8,
        repository: "github.com/acme/project",
        trunk: "main",
        members: [
          {
            number: 11,
            branch: "feature/base",
            head: commit("c"),
            base: "main",
            state: "OPEN",
            mergedAt: null,
          },
          {
            number: 12,
            branch: "feature/task",
            head: commit("b"),
            base: "feature/base",
            state: "OPEN",
            mergedAt: null,
          },
        ],
      },
    }),
  )
  const delayed = {
    state: "MERGED" as const,
    base: "feature/base",
    mergedAt: "2026-12-05T12:00:00Z",
    mergeCommit: commit("e"),
    stackStatus: "gone" as const,
    defaultBranch: "main",
  }
  const landedParent = {
    number: 11,
    branch: "feature/base",
    destination: "main",
    mergedAt: "2026-12-06T12:00:00Z",
  }
  const first = store.observe(
    projectDirectory,
    targetID,
    observation({
      ...delayed,
      containment: {
        status: "checked",
        contained: false,
        compareStatus: "behind",
        aheadBy: 0,
        behindBy: 1,
        mergeCommit: commit("e"),
        defaultBranch: "main",
        destinationBranch: "main",
      },
    }),
  )
  expect(first).toMatchObject({ state: "reconcile", lastBelowPullRequest: 11 })
  const contained = observation({
    ...delayed,
    landedParent,
    containment: {
      status: "checked",
      contained: true,
      compareStatus: "ahead",
      aheadBy: 1,
      behindBy: 0,
      mergeCommit: commit("e"),
      defaultBranch: "main",
      destinationBranch: "main",
    },
  })
  for (const facts of [
    { ...contained, landedParent: undefined },
    { ...contained, landedParent: { ...landedParent, number: 10 } },
    { ...contained, base: "unrelated" },
    { ...contained, containment: undefined },
  ])
    expect(store.observe(projectDirectory, targetID, facts).state).toBe("reconcile")
  expect(store.observe(projectDirectory, targetID, contained)).toMatchObject({
    state: "merged",
    currentMergedAt: delayed.mergedAt,
    expectedBaseBranch: "feature/base",
    nextWakeAt: null,
    reason: null,
  })
})

test("replan adopts an explicitly reviewed base and requires a fresh remote observation", () => {
  const repo = repository()
  target(repo)
  const store = new PrDeliveryStore(repo)
  store.bind(input())
  replanTaskPR(repo, {
    targetID,
    expectedHead: commit("b"),
    baseBranch: "feature/base",
    baseRevision: commit("c"),
  })
  expect(
    repo.read((db) =>
      db
        .query<{ base_branch: string; base_revision: string }, [string, string]>(
          "SELECT base_branch,base_revision FROM code_review_integration_targets WHERE project_directory=? AND target_id=?",
        )
        .get(projectDirectory, targetID),
    ),
  ).toEqual({ base_branch: "feature/base", base_revision: commit("c") })
  expect(store.read(projectDirectory, targetID)).toMatchObject({
    state: "reconcile",
    expectedBaseBranch: "feature/base",
    expectedBaseRevision: commit("c"),
  })
})

test("schema upgrade backfills every existing PR target with its landing task owner", () => {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE code_review_integration_targets (
      project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
      branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
      remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
      pull_request_json TEXT,observed_head TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_directory,target_id)
    );
    CREATE TABLE code_review_integration_target_tasks (
      project_directory TEXT NOT NULL,target_id TEXT NOT NULL,task_id TEXT NOT NULL,ordinal INTEGER NOT NULL
    );
    INSERT INTO code_review_integration_targets VALUES(
      '/project','target-old','project','feature/old','main','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'github','github.com/acme/project','99999999-9999-4999-8999-999999999999','manual','independent',
      '{"id":"PR_old","number":99,"url":"https://github.com/acme/project/pull/99","title":"Old"}',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',1,2
    );
    INSERT INTO code_review_integration_target_tasks VALUES('/project','target-old','88888888-8888-4888-8888-888888888888',0);
  `)
  installPrDeliverySchema(db)
  expect(
    db
      .query<{ task_id: string; pull_request_number: number }, []>(
        "SELECT task_id,pull_request_number FROM runner_pr_deliveries",
      )
      .get(),
  ).toEqual({ task_id: "99999999-9999-4999-8999-999999999999", pull_request_number: 99 })
  db.close()
})

test("a prefix rewrite updates the target and survivor together only after verification", () => {
  const repo = repository()
  const bound = input({ baseBranch: "feature/base" })
  target(repo, bound)
  const publications = new PublicationStore(repo)
  const originalPublication = publications.enqueue(
    {
      projectDirectory,
      taskID,
      targetID,
      reviewedCommit: bound.reviewedHead,
      remote: bound.remote,
      repository: bound.repository,
      headBranch: bound.branch,
      baseBranch: bound.baseBranch,
    },
    1,
  )
  const claim = publications.claimDue("publisher", 1, 10_000, 1)[0]!
  expect(
    publications.markPublished(
      claim.leaseOwner!,
      claim.id,
      {
        pullRequestID: bound.pullRequestID,
        pullRequestNumber: bound.pullRequestNumber,
        pullRequestURL: bound.pullRequestURL,
        pullRequestTitle: "Task PR",
      },
      2,
    ),
  ).toBe(true)
  const store = new PrDeliveryStore(repo)
  store.bind(bound)
  const parent = {
    number: 11,
    branch: bound.baseBranch,
    head: bound.baseRevision,
    base: "main",
    state: "OPEN",
    mergedAt: null,
  } as const
  const child = {
    number: 12,
    branch: bound.branch,
    head: bound.reviewedHead,
    base: parent.branch,
    state: "OPEN",
    mergedAt: null,
  } as const
  const stack = { repository: bound.repository, number: 3, trunk: "main", members: [parent, child] }
  store.observe(projectDirectory, targetID, observation({ base: parent.branch, stack }))
  const rewritten = observation({
    head: commit("c"),
    defaultBranch: "main",
    stack: {
      ...stack,
      members: [
        { ...parent, state: "MERGED", mergedAt: "2026-12-05", mergeCommit: commit("d") },
        { ...child, base: "main", head: commit("c") },
      ],
    },
  })
  const held = store.observe(projectDirectory, targetID, {
    ...rewritten,
    rewriteFailure: { reason: "Architect review required. lint failed" },
  })
  expect(held).toMatchObject({
    state: "reconcile",
    reviewedHead: child.head,
    reason: "Architect review required. lint failed",
  })
  expect(
    repo.read((db) =>
      db
        .query<{ published_commit: string }, [string]>(
          "SELECT published_commit FROM runner_publications WHERE target_id=?",
        )
        .get(targetID),
    ),
  ).toEqual({ published_commit: child.head })
  expect(
    store.observe(projectDirectory, targetID, { ...rewritten, base: "release" }, undefined, true)
      .state,
  ).toBe("reconcile")
  expect(claimPrDelivery(repo, targetID, 4, 1, "original")).toBe(true)
  const expired = store.read(projectDirectory, targetID)!
  const readback = { ...rewritten, now: 5 }
  expect(() =>
    store.observe(
      projectDirectory,
      targetID,
      readback,
      expired.version,
      true,
      undefined,
      "original",
    ),
  ).toThrow("lease expired")
  expect(claimPrDelivery(repo, targetID, 5, 10, "replacement")).toBe(true)
  expect(() =>
    store.observe(
      projectDirectory,
      targetID,
      readback,
      expired.version,
      true,
      undefined,
      "original",
    ),
  ).toThrow("newer task reconciliation")
  expect(store.read(projectDirectory, targetID)?.reviewedHead).toBe(child.head)
  const healed = store.observe(
    projectDirectory,
    targetID,
    readback,
    store.read(projectDirectory, targetID)!.version,
    true,
    undefined,
    "replacement",
  )
  expect(healed).toMatchObject({
    state: "stacked",
    reviewedHead: commit("c"),
    expectedBaseBranch: "main",
    reason: null,
  })
  expect(
    repo.read((db) =>
      db
        .query(
          "SELECT observed_head,base_branch FROM code_review_integration_targets WHERE target_id=?",
        )
        .get(targetID),
    ),
  ).toEqual({ observed_head: commit("c"), base_branch: "main" })
  expect(
    publications.enqueue(
      {
        projectDirectory,
        taskID,
        targetID,
        reviewedCommit: commit("f"),
        remote: bound.remote,
        repository: bound.repository,
        headBranch: bound.branch,
        baseBranch: "main",
      },
      3,
    ),
  ).toMatchObject({
    id: originalPublication.id,
    reviewedCommit: commit("f"),
    publishedCommit: commit("c"),
    baseBranch: "main",
    state: "queued",
  })
})
