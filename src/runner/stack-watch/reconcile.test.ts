import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  reconcileObservedStack,
  reconcileStackWatchIn,
  type EnrolledStackMember,
  type ObservedStack,
} from "./reconcile.ts"

const head = (digit: string) => digit.repeat(40)
const enrolled: EnrolledStackMember[] = [
  {
    targetID: "target-bottom",
    repository: "github.com/acme/project",
    pullRequestNumber: 10,
    branch: "feat/base",
    baseBranch: "main",
    observedHead: head("a"),
    ordinal: 0,
  },
  {
    targetID: "target-middle",
    repository: "github.com/acme/project",
    pullRequestNumber: 11,
    branch: "feat/middle",
    baseBranch: "feat/base",
    observedHead: head("b"),
    ordinal: 1,
  },
  {
    targetID: "target-top",
    repository: "github.com/acme/project",
    pullRequestNumber: 12,
    branch: "feat/top",
    baseBranch: "feat/middle",
    observedHead: head("c"),
    ordinal: 2,
  },
]

function stack(overrides: Partial<ObservedStack["members"][number]>[] = []): ObservedStack {
  const values = [
    {
      pullRequestNumber: 10,
      repository: "github.com/acme/project",
      base: { ref: "main", sha: head("0") },
      head: { ref: "feat/base", sha: head("a") },
      state: "OPEN" as const,
      mergedAt: null,
    },
    {
      pullRequestNumber: 11,
      repository: "github.com/acme/project",
      base: { ref: "feat/base", sha: head("a") },
      head: { ref: "feat/middle", sha: head("b") },
      state: "OPEN" as const,
      mergedAt: null,
    },
    {
      pullRequestNumber: 12,
      repository: "github.com/acme/project",
      base: { ref: "feat/middle", sha: head("b") },
      head: { ref: "feat/top", sha: head("c") },
      state: "OPEN" as const,
      mergedAt: null,
    },
  ]
  for (const [index, override] of overrides.entries()) Object.assign(values[index]!, override)
  return {
    stackID: 4,
    repository: "github.com/acme/project",
    trunk: "main",
    trunkHead: head("d"),
    members: values,
  }
}

test("a confirmed prefix produces merge records and retargets the surviving bottom", () => {
  const observed = stack([
    { state: "MERGED", mergedAt: "2026-12-05T12:00:00Z" },
    { base: { ref: "main", sha: head("d") } },
  ])
  expect(reconcileObservedStack(enrolled, observed)).toEqual({
    status: "advanced",
    stackID: 4,
    mergedPrefix: 1,
    topPullRequestNumber: 12,
    actions: [
      {
        kind: "merged",
        targetID: "target-bottom",
        pullRequestNumber: 10,
        mergedAt: "2026-12-05T12:00:00Z",
      },
      {
        kind: "retarget",
        targetID: "target-middle",
        pullRequestNumber: 11,
        fromBase: "feat/base",
        toBase: "main",
        toBaseHead: head("d"),
      },
    ],
  })
})

test("database reconciliation updates only the surviving enrolled target after a partial merge", () => {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE code_review_integration_targets (
      project_directory TEXT NOT NULL, target_id TEXT NOT NULL, project_id TEXT NOT NULL,
      branch TEXT NOT NULL, base_branch TEXT NOT NULL, base_revision TEXT NOT NULL,
      pull_request_json TEXT, observed_head TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      remote_name TEXT, repository TEXT, landing_task_id TEXT, merge_policy TEXT, stack_policy TEXT,
      PRIMARY KEY(project_directory,target_id)
    );
    CREATE TABLE runner_publications (project_directory TEXT NOT NULL, target_id TEXT NOT NULL, base_branch TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `)
  db.query(`INSERT INTO code_review_integration_targets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "project", "target-middle", "project", "feat/middle", "feat/base", head("b"),
    JSON.stringify({ number: 11, url: "https://github.com/acme/project/pull/11" }), head("b"), 1, 1,
    "github", "github.com/acme/project", null, "manual", "independent",
  )
  db.query(`INSERT INTO runner_publications VALUES(?,?,?,?)`).run("project", "target-middle", "feat/base", 1)
  const result = reconcileStackWatchIn({
    db,
    projectDirectory: "project",
    repository: "github.com/acme/project",
    trunk: "main",
    trunkHead: head("d"),
    members: [
      { number: 10, state: "MERGED", mergedAt: "2026-12-05T12:00:00Z", headRefName: "feat/base", headRefOid: head("a"), baseRefName: "main" },
      { number: 11, state: "OPEN", mergedAt: null, headRefName: "feat/middle", headRefOid: head("b"), baseRefName: "main" },
      { number: 12, state: "OPEN", mergedAt: null, headRefName: "feat/top", headRefOid: head("c"), baseRefName: "feat/middle" },
    ],
    now: 2,
  })
  expect(result).toMatchObject({ status: "advanced", mergedPrefix: 1, updatedTargetIDs: ["target-middle"] })
  expect(db.query(`SELECT base_branch,base_revision FROM code_review_integration_targets WHERE target_id='target-middle'`).get()).toEqual({ base_branch: "main", base_revision: head("d") })
  expect(db.query(`SELECT base_branch FROM runner_publications WHERE target_id='target-middle'`).get()).toEqual({ base_branch: "main" })
})

test("a partial merge keeps the upper PR identities and does not invent a new head", () => {
  const observed = stack([
    { state: "MERGED", mergedAt: "2026-12-05T12:00:00Z" },
    { state: "MERGED", mergedAt: "2026-12-05T12:01:00Z", base: { ref: "main", sha: head("d") } },
    { base: { ref: "main", sha: head("d") } },
  ])
  const result = reconcileObservedStack(enrolled, observed)
  expect(result.mergedPrefix).toBe(2)
  expect(result.actions.at(-1)).toEqual({
    kind: "retarget",
    targetID: "target-top",
    pullRequestNumber: 12,
    fromBase: "feat/middle",
    toBase: "main",
    toBaseHead: head("d"),
  })
})

test("a changed open head is held for an architect decision", () => {
  const observed = stack([{ head: { ref: "feat/base", sha: head("e") } }])
  expect(reconcileObservedStack(enrolled, observed)).toMatchObject({
    status: "hold",
    reason: "Pull request #10 head changed outside the recorded target",
  })
})

test("a closed unmerged member and an incomplete observation are held", () => {
  expect(reconcileObservedStack(enrolled, stack([{ state: "CLOSED" }]))).toMatchObject({
    status: "hold",
    reason: "Pull request #10 is closed without a merge",
  })
  expect(
    reconcileObservedStack(enrolled, { ...stack(), members: stack().members.slice(0, 2) }),
  ).toMatchObject({
    status: "hold",
    reason: "The remote stack observation does not include every enrolled member",
  })
})
