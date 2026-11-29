import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { Database } from "bun:sqlite"
import {
  legacyAttemptID,
  legacyAuditID,
  legacyBaseCommit,
  legacyMessageID,
  legacyPlanID,
  legacyProjectDirectory,
  legacyProjectID,
  legacyRoute,
  legacySessionID,
  legacyTaskID,
  legacyWorkspace,
} from "./legacy-v0.2.1.ts"

type LegacyRepository = {
  insert(input: unknown): { id: string }
  atomic<T>(run: (db: Database) => T): T
  close(): void
}

type LegacyPrepared = {
  repository: LegacyRepository
  close(): void
}

type LegacyRunner = {
  submit(input: unknown, owner: string): { planID: string }
  atomic<T>(run: (db: Database) => T): T
  readonly transitionIndexes: Promise<void>
}

type LegacyProgress = {
  report(input: {
    sessionID: string
    agent: string
    callID: string
    messageID: string
    message: unknown
  }): { sequence: number; text: string }
}

type LegacyAudit = new (repository: LegacyRepository) => object

const releaseRoot = resolve(process.argv[2] ?? "")
const destination = resolve(process.argv[3] ?? join(import.meta.dir, "legacy-v0.2.1.sqlite"))
const release = JSON.parse(readFileSync(join(releaseRoot, "package.json"), "utf8")) as {
  version?: string
}
if (release.version !== "0.2.1")
  throw new Error(
    `Expected a genuine 0.2.1 source archive; received ${release.version ?? "unknown"}`,
  )

const loadURL = pathToFileURL(join(releaseRoot, "src/core/load.ts")).href
const runnerURL = pathToFileURL(join(releaseRoot, "src/runner/store.ts")).href
const progressURL = pathToFileURL(join(releaseRoot, "src/progress/recorder.ts")).href
const auditURL = pathToFileURL(join(releaseRoot, "src/audit/history.ts")).href
const legacyLoad = (await import(loadURL)) as {
  prepareDatabase(info: {
    dataDirectory: string
    projectDirectory: string
    projectID: string
    options: Record<string, never>
  }): Promise<LegacyPrepared>
}
const legacyRunnerModule = (await import(runnerURL)) as {
  RunnerStore: new (repository: LegacyRepository) => LegacyRunner
}
const legacyProgressModule = (await import(progressURL)) as {
  ProgressRecorder: new (runner: LegacyRunner, projectID: string) => LegacyProgress
}
const legacyAuditModule = (await import(auditURL)) as { AuditHistory: LegacyAudit }

const dataDirectory = mkdtempSync(join(tmpdir(), "lazers-v021-fixture-"))
const originalDateNow = Date.now
Date.now = () => 1793448000000
const prepared = await legacyLoad.prepareDatabase({
  dataDirectory,
  projectDirectory: legacyProjectDirectory,
  projectID: legacyProjectID,
  options: {},
})
try {
  const repository = prepared.repository
  const runner = new legacyRunnerModule.RunnerStore(repository)
  const task = repository.insert({
    schemaVersion: 1,
    id: legacyTaskID,
    revision: 1,
    status: "submitted",
    createdAt: "2026-10-31T12:00:00.000Z",
    provenance: {
      projectID: legacyProjectID,
      projectDirectory: legacyProjectDirectory,
      workspaceDirectory: legacyWorkspace,
      sessionID: "ses-v021-architect",
      startingRevision: { kind: "git", commit: legacyBaseCommit },
    },
    proposal: {
      objective: "Preserve a genuine v0.2.1 active task through startup upgrade",
      classification: { taxonomy: "task-kind/v1", primaryKind: "feature-implementation" },
      exclusions: [],
      constraints: ["Keep the active attempt and route unchanged"],
      assumptions: [],
      writeScope: ["src/**"],
      context: [{ reference: "README.md", revision: null }],
      acceptance: [
        {
          id: "preserved",
          assertion: "The active attempt remains readable after upgrade",
          evidence: [{ kind: "verification", verificationID: "fixture-check" }],
        },
      ],
      requirements: { capabilities: [], skills: [], risk: "low" },
      verification: [{ id: "fixture-check", command: "bun test" }],
    },
  })
  if (task.id !== legacyTaskID) throw new Error("Legacy task installer did not retain its identity")

  const randomUUID = Object.getOwnPropertyDescriptor(crypto, "randomUUID")
  Object.defineProperty(crypto, "randomUUID", {
    configurable: true,
    value: () => legacyPlanID,
  })
  let planID: string
  try {
    planID = runner.submit(
      {
        requestID: "v021-queued-plan",
        objective: "Keep this accepted plan's active worker intact",
        baseCommit: legacyBaseCommit,
        workspaceMode: "isolated",
        workerModel: legacyRoute,
        nodes: [{ taskID: legacyTaskID, revision: 1, persona: "systems" }],
        dependencies: [],
        integrationOrder: [legacyTaskID],
        verification: [{ id: "combined-check", command: "bun test" }],
        acceptance: [
          {
            id: "combined-result",
            assertion: "The active worker remains attached to its plan",
            evidence: [{ kind: "verification", verificationID: "combined-check" }],
          },
        ],
      },
      "ses-v021-architect",
    ).planID
  } finally {
    if (randomUUID) Object.defineProperty(crypto, "randomUUID", randomUUID)
    else Reflect.deleteProperty(crypto, "randomUUID")
  }
  if (planID !== legacyPlanID) throw new Error("Legacy plan identity was not deterministic")
  runner.atomic((db) => {
    db.query("UPDATE runner_plans SET state='running',model=?,version=version+1 WHERE id=?").run(
      JSON.stringify(legacyRoute),
      planID,
    )
    db.query("UPDATE runner_nodes SET state='running',version=version+1 WHERE plan_id=?").run(
      planID,
    )
    db.query(
      `INSERT INTO runner_attempts(
        id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,
        base_commit,artifact,policy,state,started_at,token_count,tool_count,retry_count,cost
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?,?)`,
    ).run(
      legacyAttemptID,
      planID,
      legacyProjectDirectory,
      legacyTaskID,
      1,
      legacySessionID,
      legacyMessageID,
      legacyWorkspace,
      legacyBaseCommit,
      null,
      JSON.stringify({ agent: "lazers-implementor", model: legacyRoute }),
      1793448000000,
      1250,
      3,
      0,
      null,
    )
    db.query(
      `INSERT INTO model_mappings(scope,project_directory,task_id,persona,revision,payload)
       VALUES('project',?,'','systems',4,?)`,
    ).run(
      legacyProjectDirectory,
      JSON.stringify({
        schemaVersion: 1,
        target: { scope: "project", projectDirectory: legacyProjectDirectory },
        persona: "systems",
        revision: 4,
        route: legacyRoute,
        updatedAt: 1793448000000,
      }),
    )
    db.query("INSERT INTO lazers_settings(scope,name,value,updated_at) VALUES(?,?,?,?)").run(
      "synthetic-v0.2.1-settings",
      "limit",
      JSON.stringify(7),
      1793448000000,
    )
  })
  const progress = new legacyProgressModule.ProgressRecorder(runner, legacyProjectID)
  progress.report({
    sessionID: legacySessionID,
    agent: "lazers-implementor",
    callID: "call-v021-progress",
    messageID: legacyMessageID,
    message: "Preserve this v0.2.1 trajectory marker.",
  })

  new legacyAuditModule.AuditHistory(repository)
  repository.atomic((db) => {
    const run = {
      schemaVersion: 1,
      runID: legacyAuditID,
      projectDirectory: legacyProjectDirectory,
      workspace: legacyWorkspace,
      taskID: legacyTaskID,
      planID,
      attemptID: legacyAttemptID,
      sessionID: legacySessionID,
      agent: "auditor",
      requestID: "v021-audit",
      phase: "baseline",
      baselineRunID: null,
      startedAt: 1793448000000,
      finishedAt: 1793448001000,
      state: "completed",
      source: "fallow",
      sourcePath: null,
      error: null,
      requestInput: "{}",
    }
    const report = {
      summary: { totalFlags: 1 },
      findings: [{ findingID: "v021-finding", category: "complexity", path: "src/worker.ts" }],
    }
    db.query("INSERT INTO audit_runs VALUES(?,?,?,?,?,?,?,?)").run(
      legacyAuditID,
      legacyProjectDirectory,
      legacyTaskID,
      legacyAttemptID,
      legacySessionID,
      "v021-audit",
      1793448000000,
      JSON.stringify(run),
    )
    db.query(
      `INSERT INTO audit_sections(run_id,analysis,payload,summary,error,captured_at,finding_count)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(
      legacyAuditID,
      "fallow",
      JSON.stringify(report),
      JSON.stringify(report.summary),
      null,
      1793448001000,
      1,
    )
    db.query(
      `INSERT INTO audit_findings(
        run_id,analysis,ordinal,finding_id,section_at,category,path,line,details
      ) VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      legacyAuditID,
      "fallow",
      0,
      "v021-finding",
      1793448001000,
      "complexity",
      "src/worker.ts",
      27,
      JSON.stringify({ message: "Preserve this audit detail." }),
    )
  })

  await runner.transitionIndexes
  const schema = repository.atomic((db) => ({
    tableCount: db
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .get()!.count,
    reviewTables: db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'code_review_%'",
      )
      .all()
      .map((row) => row.name),
    task: db.query("SELECT id FROM tasks WHERE id=?").get(legacyTaskID),
    attempt: db.query("SELECT id FROM runner_attempts WHERE id=?").get(legacyAttemptID),
  }))
  if (
    schema.tableCount !== 146 ||
    schema.reviewTables.length !== 0 ||
    !schema.task ||
    !schema.attempt
  )
    throw new Error(`Unexpected v0.2.1 seed shape: ${JSON.stringify(schema)}`)
} finally {
  prepared.close()
  Date.now = originalDateNow
}

mkdirSync(dirname(destination), { recursive: true })
rmSync(destination, { force: true })
copyFileSync(join(dataDirectory, "tasks.sqlite"), destination)
rmSync(dataDirectory, { recursive: true, force: true })
console.log(
  JSON.stringify({
    provenance: "v0.2.1",
    releaseSource: releaseRoot,
    output: destination,
    size: readFileSync(destination).byteLength,
  }),
)
