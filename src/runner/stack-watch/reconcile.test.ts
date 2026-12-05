import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { reconcileStackWatchIn } from "./reconcile.ts"

const head = (digit: string) => digit.repeat(40)

test("a group observation recognizes a retarget while leaving task and publication updates to the task reconciler", () => {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE code_review_integration_targets (
      project_directory TEXT NOT NULL, target_id TEXT NOT NULL, project_id TEXT NOT NULL,
      branch TEXT NOT NULL, base_branch TEXT NOT NULL, base_revision TEXT NOT NULL,
      pull_request_json TEXT, observed_head TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      remote_name TEXT, repository TEXT, landing_task_id TEXT, merge_policy TEXT, stack_policy TEXT,
      PRIMARY KEY(project_directory,target_id)
    );
    CREATE TABLE runner_publications (project_directory TEXT NOT NULL, target_id TEXT NOT NULL, base_branch TEXT NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL);
  `)
  db.query(`INSERT INTO code_review_integration_targets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "project",
    "target-middle",
    "project",
    "feat/middle",
    "feat/base",
    head("b"),
    JSON.stringify({ number: 11, url: "https://github.com/acme/project/pull/11" }),
    head("b"),
    1,
    1,
    "github",
    "github.com/acme/project",
    null,
    "manual",
    "independent",
  )
  db.query(`INSERT INTO runner_publications VALUES(?,?,?,?,?)`).run(
    "project",
    "target-middle",
    "feat/base",
    1,
    "queued",
  )
  const result = reconcileStackWatchIn({
    db,
    projectDirectory: "project",
    repository: "github.com/acme/project",
    trunk: "main",
    members: [
      {
        number: 10,
        state: "MERGED",
        mergedAt: "2026-12-05T12:00:00Z",
        headRefName: "feat/base",
        headRefOid: head("a"),
        baseRefName: "main",
      },
      {
        number: 11,
        state: "OPEN",
        mergedAt: null,
        headRefName: "feat/middle",
        headRefOid: head("b"),
        baseRefName: "main",
        baseRefOid: head("d"),
      },
      {
        number: 12,
        state: "OPEN",
        mergedAt: null,
        headRefName: "feat/top",
        headRefOid: head("c"),
        baseRefName: "feat/middle",
      },
    ],
    now: 2,
  })
  expect(result).toBeNull()
  expect(
    db
      .query(
        `SELECT base_branch,base_revision FROM code_review_integration_targets WHERE target_id='target-middle'`,
      )
      .get(),
  ).toEqual({ base_branch: "feat/base", base_revision: head("b") })
  expect(
    db.query(`SELECT base_branch FROM runner_publications WHERE target_id='target-middle'`).get(),
  ).toEqual({ base_branch: "feat/base" })
})

test("database reconciliation waits when GitHub has not retargeted the survivor", () => {
  const db = new Database(":memory:")
  db.exec(`
    CREATE TABLE code_review_integration_targets (
      project_directory TEXT NOT NULL, target_id TEXT NOT NULL, project_id TEXT NOT NULL,
      branch TEXT NOT NULL, base_branch TEXT NOT NULL, base_revision TEXT NOT NULL,
      pull_request_json TEXT, observed_head TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      remote_name TEXT, repository TEXT, landing_task_id TEXT, merge_policy TEXT, stack_policy TEXT,
      PRIMARY KEY(project_directory,target_id)
    );
    CREATE TABLE runner_publications (project_directory TEXT NOT NULL, target_id TEXT NOT NULL, base_branch TEXT NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL);
  `)
  db.query(`INSERT INTO code_review_integration_targets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "project",
    "target-middle",
    "project",
    "feat/middle",
    "feat/base",
    head("b"),
    JSON.stringify({ number: 11, url: "https://github.com/acme/project/pull/11" }),
    head("b"),
    1,
    1,
    "github",
    "github.com/acme/project",
    null,
    "manual",
    "independent",
  )
  const result = reconcileStackWatchIn({
    db,
    projectDirectory: "project",
    repository: "github.com/acme/project",
    trunk: "main",
    trunkHead: head("d"),
    members: [
      {
        number: 10,
        state: "MERGED",
        mergedAt: "2026-12-05T12:00:00Z",
        headRefName: "feat/base",
        headRefOid: head("a"),
        baseRefName: "main",
      },
      {
        number: 11,
        state: "OPEN",
        mergedAt: null,
        headRefName: "feat/middle",
        headRefOid: head("b"),
        baseRefName: "feat/base",
      },
    ],
    now: 2,
  })
  expect(result).toContain("wait for GitHub to retarget")
  expect(db.query(`SELECT base_branch FROM code_review_integration_targets`).get()).toEqual({
    base_branch: "feat/base",
  })
})
