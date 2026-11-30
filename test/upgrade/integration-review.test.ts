import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CodeReviewIntegrationStore } from "../../src/code-review/integrations/store.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import {
  installRequiredDatabase,
  requiredDatabaseSteps,
} from "../../src/storage/installation/required.ts"
import type { SchemaInstallationExtension } from "../../src/storage/installation/contract.ts"
import { installExtensions } from "../../src/storage/installation/contract.ts"
import { TaskRepository, taskDatabasePath } from "../../src/storage.ts"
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
    ).toEqual({ generation: 1 })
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
    ).toEqual({ generation: 1 })
    expect(repository.schemaDrift()).toMatchObject({ missingTables: [], generationDrift: [] })
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
})
