import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodeReviewIntegrationStore } from "../../src/code-review/integrations/store.ts"
import { IntegrationReviewStore } from "../../src/runner/integration-review/store.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import {
  installRequiredDatabase,
  requiredDatabaseSteps,
} from "../../src/storage/installation/required.ts"
import type { SchemaInstallationExtension } from "../../src/storage/installation/contract.ts"
import { installExtensions } from "../../src/storage/installation/contract.ts"
import { TaskRepository, taskDatabasePath } from "../../src/storage.ts"
import { schemaModules } from "../../src/database-schema.ts"
import { validProposal } from "../proposal.ts"

const base = "b".repeat(40)
const artifact = "c".repeat(40)
const route = { providerID: "opencode", id: "test-model" }

function task(repository: TaskRepository, id: string, objective: string) {
  const proposal = validProposal()
  proposal.objective = objective
  return repository.insert({
    schemaVersion: 1,
    id,
    revision: 1,
    status: "submitted",
    createdAt: "2026-11-29T00:00:00.000Z",
    provenance: {
      projectID: "integration-review-upgrade",
      projectDirectory: repository.projectDirectory,
      workspaceDirectory: repository.projectDirectory,
      sessionID: "ses-upgrade-architect",
      startingRevision: { kind: "git", commit: base },
    },
    proposal,
  })
}

function draftPlan(runner: RunnerStore, taskID: string, requestID: string) {
  return runner.submit(
    {
      requestID,
      objective: "Preserve integration-review upgrade lineage",
      draft: true,
      baseCommit: base,
      workerModel: route,
      nodes: [{ taskID, revision: 1 }],
      dependencies: [],
      integrationOrder: [taskID],
      verification: validProposal().verification,
      acceptance: validProposal().acceptance,
    },
    "ses-upgrade-architect",
  ).planID
}

function makeRepository(root: string) {
  const dataDirectory = join(root, "data")
  const projectDirectory = join(root, "project")
  mkdirSync(dataDirectory)
  mkdirSync(projectDirectory)
  return {
    dataDirectory,
    projectDirectory,
    repository: new TaskRepository(taskDatabasePath(dataDirectory), projectDirectory, {
      deferSchemaInstallation: true,
    }),
  }
}

test("pre-release startup adds review storage without rewriting active work or old landings", () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-integration-review-upgrade-"))
  const { repository, projectDirectory } = makeRepository(root)
  const info = { projectDirectory, projectID: "integration-review-upgrade", options: {} }
  try {
    installExtensions(
      repository,
      requiredDatabaseSteps(info).filter((step) => step.name !== "integration-review"),
    )
    const runner = new RunnerStore(repository)
    const integratedTaskID = "50000000-0000-4000-8000-000000000001"
    const activeTaskID = "50000000-0000-4000-8000-000000000002"
    task(repository, integratedTaskID, "Retain already integrated history")
    task(repository, activeTaskID, "Retain a live pre-upgrade candidate")
    const integratedPlanID = draftPlan(runner, integratedTaskID, "old-integrated")
    const activePlanID = draftPlan(runner, activeTaskID, "old-active")

    runner.atomic((db) => {
      db.query(
        "UPDATE runner_plans SET state='integrated',artifact=?,version=version+1 WHERE id=?",
      ).run(artifact, integratedPlanID)
      db.query(
        "UPDATE runner_nodes SET state='accepted',artifact=?,version=version+1 WHERE plan_id=?",
      ).run(artifact, integratedPlanID)
      db.query("UPDATE runner_plans SET state='running',version=version+1 WHERE id=?").run(
        activePlanID,
      )
      db.query("UPDATE runner_nodes SET state='running',version=version+1 WHERE plan_id=?").run(
        activePlanID,
      )
      db.query(
        `INSERT INTO runner_attempts(
          id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,
          base_commit,artifact,policy,state,started_at,token_count,tool_count,retry_count,cost
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?,?)`,
      ).run(
        "60000000-0000-4000-8000-000000000001",
        activePlanID,
        projectDirectory,
        activeTaskID,
        1,
        "ses-upgrade-worker",
        "msg-upgrade-worker",
        projectDirectory,
        base,
        null,
        JSON.stringify({ agent: "lazers-implementor", model: route }),
        1795900000000,
        null,
        0,
        0,
        null,
      )
    })
    runner.record(integratedPlanID, integratedTaskID, "TASK_INTEGRATION_RECORDED", {
      artifact,
      head: artifact,
      targetBranch: "main",
    })
    const oldLanding = new CodeReviewIntegrationStore(repository).integrations(
      integratedTaskID,
      10,
    ).integrations
    expect(oldLanding).toHaveLength(1)
    expect(
      repository.read((db) =>
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='runner_integration_reviews'",
          )
          .get(),
      ),
    ).toBeNull()

    installRequiredDatabase(repository, info)

    expect(
      new CodeReviewIntegrationStore(repository).integrations(integratedTaskID, 10).integrations,
    ).toEqual(oldLanding)
    expect(runner.plan(integratedPlanID)?.state).toBe("integrated")
    expect(runner.plan(integratedPlanID)?.artifact).toBe(artifact)
    expect(runner.plan(activePlanID)?.state).toBe("running")
    expect(runner.attempts(activePlanID)).toMatchObject([
      {
        id: "60000000-0000-4000-8000-000000000001",
        state: "running",
        session_id: "ses-upgrade-worker",
        artifact: null,
      },
    ])
    expect(
      repository.read((db) =>
        db
          .query<{ generation: number }, []>(
            "SELECT generation FROM schema_modules WHERE module='integration-review'",
          )
          .get(),
      ),
    ).toEqual({ generation: schemaModules["integration-review"].generation })
    expect(
      repository.read((db) =>
        db
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM runner_integration_reviews")
          .get(),
      ),
    ).toEqual({ count: 0 })
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("integration-review installer failure rolls back its module and can retry", () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-integration-review-install-failure-"))
  const { repository, projectDirectory } = makeRepository(root)
  const info = { projectDirectory, projectID: "integration-review-install-failure", options: {} }
  try {
    const required = requiredDatabaseSteps(info)
    const extension = required.find((step) => step.name === "integration-review")
    if (!extension || !("generation" in extension))
      throw new Error("Integration-review schema extension is not registered")
    const steps = required.filter((step) => step.name !== "integration-review")
    installExtensions(repository, steps)
    let activations = 0
    const extensionStep: SchemaInstallationExtension = extension
    const failedInstall = [
      ...steps,
      {
        ...extensionStep,
        install(db: Parameters<SchemaInstallationExtension["install"]>[0]) {
          extensionStep.install(db)
          throw new Error("injected integration-review installer failure")
        },
        activate() {
          activations++
        },
      },
    ]
    const priorVersion = repository.read((db) => db.query("PRAGMA user_version").get())
    expect(() => installExtensions(repository, failedInstall)).toThrow(
      "injected integration-review installer failure",
    )
    expect(activations).toBe(0)
    expect(repository.read((db) => db.query("PRAGMA user_version").get())).toEqual(priorVersion)
    expect(
      repository.read((db) =>
        db.query("SELECT 1 FROM schema_modules WHERE module='integration-review'").get(),
      ),
    ).toBeNull()
    expect(
      repository.read((db) =>
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='runner_integration_reviews'",
          )
          .get(),
      ),
    ).toBeNull()

    installExtensions(repository, [...steps, { ...extensionStep, activate: () => activations++ }])
    expect(activations).toBe(1)
    expect(
      repository.read((db) =>
        db
          .query<{ generation: number }, []>(
            "SELECT generation FROM schema_modules WHERE module='integration-review'",
          )
          .get(),
      ),
    ).toEqual({ generation: schemaModules["integration-review"].generation })
    expect(repository.schemaDrift()).toMatchObject({ missingTables: [], generationDrift: [] })
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("first-generation reviews keep their candidate, report and history", () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-integration-review-generation-"))
  const { repository, projectDirectory } = makeRepository(root)
  const info = { projectDirectory, projectID: "integration-review-upgrade", options: {} }
  try {
    installExtensions(
      repository,
      requiredDatabaseSteps(info).filter((step) => step.name !== "integration-review"),
    )
    const runner = new RunnerStore(repository)
    const taskID = "50000000-0000-4000-8000-000000000003"
    task(repository, taskID, "Keep first-generation reviews")
    const planID = draftPlan(runner, taskID, "first-generation")
    const reviewID = (n: number) => `70000000-0000-4000-8000-00000000000${n}`
    const oldStates = ["report-ready", "repair-needed", "reviewing", "landed"]
    repository.installSchema(
      "integration-review",
      1,
      ["runner_integration_reviews", "runner_integration_review_history"],
      (db) => {
        db.exec(`
          CREATE TABLE runner_integration_reviews (
            id TEXT PRIMARY KEY, project_directory TEXT NOT NULL, identity_key TEXT NOT NULL UNIQUE,
            plan_id TEXT NOT NULL REFERENCES runner_plans(id), scope TEXT NOT NULL, task_id TEXT,
            task_ids_json TEXT NOT NULL, artifact TEXT NOT NULL, target_id TEXT,
            target_branch TEXT NOT NULL, target_baseline_head TEXT NOT NULL,
            candidate_head TEXT NOT NULL, reviewed_head TEXT NOT NULL, final_commit TEXT,
            accepted_target_head TEXT, workspace TEXT, checks_json TEXT NOT NULL,
            participants_json TEXT NOT NULL, state TEXT NOT NULL, report_json TEXT,
            session_id TEXT, prompt_id TEXT, prompt_state TEXT NOT NULL DEFAULT 'none',
            model_json TEXT, round INTEGER NOT NULL DEFAULT 0, reason TEXT,
            reconciliation_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
            version INTEGER NOT NULL DEFAULT 1
          );
          CREATE INDEX runner_integration_reviews_plan
            ON runner_integration_reviews(project_directory,plan_id,created_at DESC,id);
          CREATE INDEX runner_integration_reviews_target
            ON runner_integration_reviews(project_directory,target_id,target_branch,state);
          CREATE TABLE runner_integration_review_history (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            review_id TEXT NOT NULL REFERENCES runner_integration_reviews(id), request_id TEXT,
            event TEXT NOT NULL, actor TEXT NOT NULL, payload_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `)
        const report = JSON.stringify({
          schema: "lazers-integration-review-report/v1",
          reviewID: reviewID(0),
          findings: [{ id: "f", severity: "low", summary: "Kept", disposition: "fixed" }],
          fixes: [{ commit: artifact, summary: "Fix", findingIDs: ["f"], paths: ["a.ts"] }],
          coverage: { selected: ["c"], omitted: [], uncertain: [] },
          checks: [{ id: "c", command: "bun test", result: "passed", exitCode: 0, evidence: "ok" }],
          finalCommit: artifact,
          concerns: [],
        })
        const checks = JSON.stringify([
          { id: "c", scope: "combined", taskID: null, command: "bun test" },
        ])
        oldStates.forEach((state, index) => {
          db.query(
            `INSERT INTO runner_integration_reviews(
               id,project_directory,identity_key,plan_id,scope,task_id,task_ids_json,artifact,
               target_branch,target_baseline_head,candidate_head,reviewed_head,final_commit,
               checks_json,participants_json,state,report_json,session_id,prompt_state,reason,
               created_at,updated_at
             ) VALUES(?,?,?,?,'task',?,?,?,'main',?,?,?,?,?,?,?,?,?,'sent',?,?,?)`,
          ).run(
            reviewID(index),
            projectDirectory,
            `key-${index}`,
            planID,
            taskID,
            JSON.stringify([taskID]),
            artifact,
            base,
            artifact,
            artifact,
            artifact,
            checks,
            "[]",
            state,
            state === "reviewing" ? null : report,
            `ses-old-${index}`,
            "Recorded reason",
            index,
            index,
          )
          db.query(
            `INSERT INTO runner_integration_review_history(
               review_id,request_id,event,actor,payload_json,created_at
             ) VALUES(?,'r','staged','architect','{"kept":true}',?)`,
          ).run(reviewID(index), index)
        })
      },
    )

    installRequiredDatabase(repository, info)

    const reviews = new IntegrationReviewStore(repository)
    const converted = oldStates.map((_, index) => reviews.get(reviewID(index))!)
    expect(converted.map(({ state }) => state)).toEqual([
      "reported",
      "reported",
      "stopped",
      "landed",
    ])
    expect(converted.map(({ problems }) => problems)).toEqual([
      [],
      ["Recorded reason"],
      ["Recorded reason"],
      [],
    ])
    expect(converted[0]).toMatchObject({
      candidateHead: artifact,
      baselineHead: base,
      sessionID: "ses-old-0",
      architectSessionID: "ses-upgrade-architect",
      report: { findings: [{ id: "f" }], checks: [{ id: "c", exitCode: 0 }] },
    })
    expect(reviews.history(converted[0]!).items).toMatchObject([
      { event: "staged", actor: "architect", detail: { kept: true }, createdAt: 0 },
    ])
    expect(repository.schemaDrift()).toMatchObject({ missingTables: [], generationDrift: [] })
    expect(repository.schemaDrift().undeclaredTables).not.toContain(
      "runner_integration_review_history",
    )
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
})
