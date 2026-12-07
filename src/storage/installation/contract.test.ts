import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CODE_REVIEW_CONTRACT_VERSION,
  type CodeReviewComparison,
} from "../../code-review/contract.ts"
import { CodeReviewStore } from "../../code-review/comparisons/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { codeReviewInstallationExtensions } from "./review.ts"
import type { SchemaInstallationExtension } from "./contract.ts"
import { installExtensions } from "./contract.ts"
import { TaskRepository } from "../../storage.ts"

const directories: string[] = []
const repositories: TaskRepository[] = []

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function open() {
  const directory = mkdtempSync(join(tmpdir(), "lazers-installation-contract-"))
  directories.push(directory)
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), "/repo")
  repositories.push(repository)
  return repository
}

test("schema extensions roll back together and activate only after a successful commit", () => {
  const repository = open()
  const activations: boolean[] = []
  const schema: SchemaInstallationExtension = {
    name: "installation-contract-test",
    generation: 1,
    tables: ["installation_contract_rows"],
    install: (db) => db.exec("CREATE TABLE installation_contract_rows(value TEXT)"),
    activate: (repo) => {
      activations.push(!repo.sharedConnection.db.inTransaction)
    },
  }
  const failure: SchemaInstallationExtension = {
    name: "installation-failure-test",
    generation: 1,
    tables: ["installation_failure_rows"],
    install: (db) => {
      db.exec("CREATE TABLE installation_failure_rows(value TEXT)")
      throw new Error("injected installer failure")
    },
    activate: () => {
      throw new Error("failed extensions must not activate")
    },
  }

  expect(() => installExtensions(repository, [schema, failure])).toThrow(
    "injected installer failure",
  )
  expect(activations).toEqual([])
  expect(
    repository.read((db) => ({
      schema: db
        .query("SELECT * FROM schema_modules WHERE module='installation-contract-test'")
        .get(),
      table: db
        .query(
          "SELECT * FROM sqlite_master WHERE type='table' AND name='installation_contract_rows'",
        )
        .get(),
    })),
  ).toEqual({ schema: null, table: null })

  installExtensions(repository, [schema])
  expect(activations).toEqual([true])
  installExtensions(repository, [schema])
  expect(activations).toEqual([true, true])
  expect(
    repository.read((db) =>
      db
        .query<{ generation: number }, []>(
          "SELECT generation FROM schema_modules WHERE module='installation-contract-test'",
        )
        .get(),
    ),
  ).toEqual({ generation: 1 })
})

test("connection once keys and callbacks from a rolled-back installation are retryable", () => {
  const repository = open()
  let installs = 0
  let activations = 0
  const install = () => {
    repository.sharedConnection.once("rollback-once-test", (db) => {
      installs++
      db.exec("CREATE TABLE rollback_once_test(value TEXT)")
    })
  }

  expect(() =>
    repository.installationTransaction(() => {
      install()
      repository.afterCommit(() => activations++)
      throw new Error("abort installation")
    }),
  ).toThrow("abort installation")
  expect(installs).toBe(1)
  expect(activations).toBe(0)
  expect(
    repository.read((db) =>
      db
        .query("SELECT * FROM sqlite_master WHERE type='table' AND name='rollback_once_test'")
        .get(),
    ),
  ).toBeNull()

  repository.installationTransaction(install)
  repository.installationTransaction(install)
  expect(installs).toBe(2)
  repository.installationTransaction(() => repository.afterCommit(() => activations++))
  expect(activations).toBe(1)
})

test("Review's pre-release tables join startup installation without losing pinned comparisons", () => {
  const repository = open()
  const taskID = "70cc1c08-0530-43ad-aad2-70b934243dbd"
  const comparisonID = "a".repeat(64)
  const comparison: CodeReviewComparison = {
    identity: {
      version: CODE_REVIEW_CONTRACT_VERSION,
      comparisonID,
      projectID: "review-project",
      taskID,
      planID: null,
      attemptID: null,
      mode: "task",
      baseRevision: null,
      headRevision: null,
      snapshotID: null,
      capturedAt: 1,
      attribution: "committed",
    },
    available: true,
    unavailableReason: null,
    fileCount: 0,
    changedCount: 0,
    sides: [],
    sourceName: "codeReview.files",
    taskReference: "LZ-1",
    taskTitle: "Pinned pre-release comparison",
    planContext: null,
  }

  repository.atomic((db) => {
    for (const extension of codeReviewInstallationExtensions) extension.install(db)
    db.exec("DROP INDEX code_review_delivery_branch")
    for (const column of [
      "remote_name",
      "repository",
      "landing_task_id",
      "merge_policy",
      "stack_policy",
      "review_policy_json",
    ])
      db.exec(`ALTER TABLE code_review_integration_targets DROP COLUMN ${column}`)
    db.query(
      `INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,branch,base_branch,base_revision,observed_head,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      repository.projectDirectory,
      taskID,
      "review-project",
      "feature",
      "main",
      comparisonID,
      comparisonID,
      1,
      1,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,0)").run(
      repository.projectDirectory,
      taskID,
      taskID,
    )
    db.query(
      `INSERT INTO code_review_comparisons(
         project_directory,comparison_id,task_id,plan_id,attempt_id,mode,identity_json,result_json,created_at
       ) VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      repository.projectDirectory,
      comparisonID,
      taskID,
      null,
      null,
      "task",
      JSON.stringify(comparison.identity),
      JSON.stringify(comparison),
      1,
    )
  })

  installExtensions(repository, codeReviewInstallationExtensions)
  const store = new CodeReviewStore(repository)
  expect(store.comparison(comparisonID)).toEqual(comparison)
  expect(
    new CodeReviewIntegrationTargetStore(repository).targetForTask(taskID)?.target,
  ).toMatchObject({
    branch: "feature",
    baseBranch: "main",
    taskIDs: [taskID],
    repository: null,
    landingTaskID: null,
    mergePolicy: null,
    stackPolicy: null,
  })
  const targetID = new CodeReviewIntegrationTargetStore(repository).targetForTask(taskID)!.target.id
  expect(new CodeReviewIntegrationTargetStore(repository).readReviewPolicy(targetID)).toEqual({
    mergePolicy: null,
    reviewers: [],
    requiredJobs: [],
    humanApprovals: 0,
  })
  expect(
    repository.read((db) =>
      db
        .query<{ module: string; generation: number }, []>(
          "SELECT module,generation FROM schema_modules WHERE module LIKE 'code-review%' ORDER BY module",
        )
        .all(),
    ),
  ).toEqual([
    { module: "code-review", generation: 7 },
    { module: "code-review-discussions", generation: 1 },
    { module: "code-review-symbols", generation: 1 },
  ])
})
