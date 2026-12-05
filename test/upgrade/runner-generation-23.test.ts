import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CodeReviewComparison } from "../../src/code-review/contract.ts"
import { prepareDatabase } from "../../src/core/load.ts"
import { currentAdoptionInputFingerprint } from "../../src/runner/adoption-preparation.ts"
import { IntegrationReviewStore } from "../../src/runner/integration-review/store.ts"
import { RunnerStore, type AdoptionRow } from "../../src/runner/store.ts"
import { installExtensions } from "../../src/storage/installation/contract.ts"
import {
  installRequiredDatabase,
  requiredDatabaseSteps,
} from "../../src/storage/installation/required.ts"
import { TaskRepository, taskDatabasePath } from "../../src/storage.ts"
import { schemaModules } from "../../src/database-schema.ts"

const projectDirectory = "/synthetic/lazers-runner-g23"
const projectID = "synthetic-runner-g23"
const taskID = "73000000-0000-4000-8000-000000000001"
const attemptID = "73000000-0000-4000-8000-000000000002"
const adoptionID = "73000000-0000-4000-8000-000000000003"
const newColumns = ["candidate_index", "candidate_workspace"]
const reviewIndex = "code_review_files_side_object"
const retainedChecksTrigger = "task_schedule_q_runner_retained_verifications_update_task"
const isRetiredTrigger = (name: string) => name.startsWith("automata_link_")

function runnerMarker(db: Database) {
  return db
    .query<{ generation: number; installed_at: number; tables_json: string }, []>(
      "SELECT generation,installed_at,tables_json FROM schema_modules WHERE module='runner'",
    )
    .get()!
}

function codeReviewMarker(db: Database) {
  return db
    .query<{ generation: number; installed_at: number; tables_json: string }, []>(
      "SELECT generation,installed_at,tables_json FROM schema_modules WHERE module='code-review'",
    )
    .get()!
}

function seedLegacyComparison(db: Database) {
  // Populate the disposable generation-3 copy without a store that would upgrade it.
  const identity = {
    version: 1,
    comparisonID: "a".repeat(64),
    projectID,
    taskID,
    planID: null,
    attemptID,
    mode: "attempt",
    baseRevision: "a".repeat(40),
    headRevision: "b".repeat(40),
    snapshotID: null,
    capturedAt: null,
    attribution: "committed",
  } as const
  const comparison: CodeReviewComparison = {
    identity,
    available: true,
    unavailableReason: null,
    fileCount: 1,
    changedCount: 1,
    sides: ["base", "head"],
    sourceName: "codeReview.files",
    taskReference: "SYN-1",
    taskTitle: "Synthetic legacy comparison",
    planContext: null,
  }
  db.query(
    `INSERT INTO code_review_comparisons
     VALUES (?,?,?,NULL,?,'attempt',?,?,0)`,
  ).run(
    projectDirectory,
    identity.comparisonID,
    taskID,
    attemptID,
    JSON.stringify(identity),
    JSON.stringify(comparison),
  )
  db.query(
    `INSERT INTO code_review_files
     VALUES (?,?,'head','src/added.ts','100644',?,8,'text','added',1,'[]','[]')`,
  ).run(projectDirectory, identity.comparisonID, "c".repeat(40))
}

function reviewRows(db: Database) {
  return {
    comparisons: db.query("SELECT * FROM code_review_comparisons ORDER BY rowid").all(),
    files: db.query("SELECT * FROM code_review_files ORDER BY rowid").all(),
  }
}

function integrationReviewRows(db: Database) {
  return db
    .query(
      `SELECT id,project_directory,plan_id,scope,task_id,task_ids_json,artifact,target_id,
       target_branch,baseline_head,candidate_head,final_commit,workspace,checks_json,
       participants_json,state,report_json,problems_json,architect_session_id,session_id,
       prompt_id,prompt_sent,model_json,round,reason,instructions,detail,created_at,updated_at,version
       FROM runner_integration_reviews ORDER BY rowid`,
    )
    .all()
}

function adoptionColumns(db: Database) {
  return db
    .query<{ name: string; type: string; notnull: number; dflt_value: string | null }, []>(
      `SELECT name,type,"notnull",dflt_value FROM pragma_table_info('runner_adoptions') ORDER BY cid`,
    )
    .all()
}

function schema(db: Database) {
  return db
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type,name,sql FROM sqlite_master ORDER BY type,name",
    )
    .all()
}

function history(db: Database) {
  return [
    "tasks",
    "runner_plans",
    "runner_nodes",
    "runner_attempts",
    "runner_transitions",
    "runner_adoption_checks",
    "runner_adoption_evidence",
  ].map((table) => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all())
}

function legacyContents(db: Database) {
  return {
    schema: schema(db),
    marker: runnerMarker(db),
    codeReviewMarker: codeReviewMarker(db),
    columns: adoptionColumns(db),
    history: history(db),
    review: reviewRows(db),
    integrationReviews: integrationReviewRows(db),
    adoption: db
      .query<Omit<AdoptionRow, "candidate_index" | "candidate_workspace">, [string]>(
        "SELECT * FROM runner_adoptions WHERE id=?",
      )
      .get(adoptionID)!,
  }
}

async function withLegacyDatabase(
  run: (
    path: string,
    info: Parameters<typeof prepareDatabase>[0],
    before: ReturnType<typeof legacyContents>,
  ) => Promise<void>,
) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "lazers-runner-g23-upgrade-"))
  const path = taskDatabasePath(dataDirectory)
  try {
    writeFileSync(
      path,
      Bun.gunzipSync(
        readFileSync(join(import.meta.dir, "fixtures/runner-generation-23.sqlite.gz")),
      ),
    )
    // Open the writable copy so SQLite can initialize its WAL sidecars.
    const original = new Database(path, { strict: true })
    let before: ReturnType<typeof legacyContents>
    try {
      expect(codeReviewMarker(original).generation).toBe(3)
      seedLegacyComparison(original)
      before = legacyContents(original)
      expect(before.schema.some(({ name }) => isRetiredTrigger(name))).toBe(true)
    } finally {
      original.close()
    }
    expect(before.marker.generation).toBe(23)
    expect(before.columns.map(({ name }) => name)).not.toContain("candidate_index")
    expect(before.columns.map(({ name }) => name)).not.toContain("candidate_workspace")
    expect(before.adoption).toMatchObject({ id: adoptionID, attempt_id: attemptID })
    await run(path, { dataDirectory, projectDirectory, projectID, options: {} }, before)
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true })
  }
}

function expectInstalled(repository: TaskRepository, before: ReturnType<typeof legacyContents>) {
  // Observe the schema before constructing any runtime reader (which also installs).
  repository.read((db) => {
    expect(codeReviewMarker(db).generation).toBe(schemaModules["code-review"].generation)
    expect(schema(db).find(({ name }) => name === reviewIndex)).toEqual({
      type: "index",
      name: reviewIndex,
      sql: `CREATE INDEX code_review_files_side_object
        ON code_review_files(project_directory,comparison_id,side,object_id,path)
        WHERE object_id IS NOT NULL`,
    })
    expect(schema(db).some(({ name }) => isRetiredTrigger(name))).toBe(false)
    expect(schema(db).some(({ name }) => name === retainedChecksTrigger)).toBe(true)
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name='automata_native_schedules'").get(),
    ).toBeNull()
    const marker = runnerMarker(db)
    expect(marker.generation).toBe(schemaModules.runner.generation)
    const installedTables = new Set(JSON.parse(marker.tables_json) as string[])
    for (const table of JSON.parse(before.marker.tables_json) as string[])
      expect(installedTables.has(table)).toBe(true)
    expect(adoptionColumns(db)).toEqual([
      ...before.columns,
      ...newColumns.map((name) => ({ name, type: "TEXT", notnull: 1, dflt_value: "''" })),
    ])
  })
}

async function expectPreserved(
  repository: TaskRepository,
  before: ReturnType<typeof legacyContents>,
) {
  const runner = new RunnerStore(repository)
  await runner.transitionIndexes
  const active = runner.activeAdoptions()
  expect(active).toHaveLength(1)
  const adoption = active[0]!
  expect(runner.activeAdoptionForTask(adoption.plan_id, taskID)).toEqual(adoption)
  expect(runner.activeAdoptions(adoption.plan_id)).toEqual([adoption])
  expect(adoption).toEqual({ ...before.adoption, candidate_index: "", candidate_workspace: "" })
  expect(adoption.input_fingerprint).toMatch(/^v2:[0-9a-f]{64}$/)
  expect(
    currentAdoptionInputFingerprint(runner, projectID, runner.plan(adoption.plan_id)!, adoption),
  ).toBe(adoption.input_fingerprint)
  expect(repository.get(taskID)?.id).toBe(taskID)
  expect(runner.attempts(adoption.plan_id)).toMatchObject([{ id: attemptID, state: "failed" }])
  expect(runner.adoptionChecks(adoptionID)).toMatchObject([
    {
      input_fingerprint: adoption.input_fingerprint,
      state: "completed",
      receipt: '{"exitCode":0}',
    },
  ])
  expect(new IntegrationReviewStore(repository).forPlan(adoption.plan_id, 1)).toMatchObject([
    { state: "staged", participants: [{ taskID, attemptID }] },
  ])
  repository.read((db) => {
    // The runner installer refreshes the observation trigger to watch the added columns.
    const trigger = "observation_revision_runner_adoptions_UPDATE"
    const otherObjects = (objects: ReturnType<typeof schema>) =>
      objects.filter(({ name }) => name !== "runner_adoptions" && name !== trigger)
    const current = schema(db)
    const currentByName = new Map(
      otherObjects(current)
        .filter(
          ({ name }) =>
            name !== reviewIndex &&
            name !== retainedChecksTrigger &&
            name !== "runner_integration_reviews",
        )
        .map((object) => [object.name, object]),
    )
    for (const object of otherObjects(before.schema).filter(
      ({ name }) => !isRetiredTrigger(name) && name !== "runner_integration_reviews",
    )) {
      if (object.name === "task_schedule_q_runner_transitions_insert_task_plan_reservations") {
        const sql = currentByName.get(object.name)?.sql
        expect(sql).toContain(
          "NEW.event='INTEGRATION_TARGET_RECORDED' AND member.value IS NOT NULL",
        )
        expect(sql).toContain("json_each(NEW.payload,'$.target.taskIDs')")
        continue
      }
      if (object.name === "code_review_integration_targets") {
        expect(currentByName.get(object.name)?.sql).toBe(
          object.sql?.replace(
            "updated_at INTEGER NOT NULL,",
            "updated_at INTEGER NOT NULL, remote_name TEXT, repository TEXT, landing_task_id TEXT, merge_policy TEXT, stack_policy TEXT, review_policy_json TEXT,",
          ),
        )
        continue
      }
      const expected =
        object.name === "gambit_builder_runs" && object.sql
          ? {
              ...object,
              sql: object.sql.replace(/\)$/, ", completion_enabled INTEGER NOT NULL DEFAULT 0)"),
            }
          : object
      expect(currentByName.get(object.name)).toEqual(expected)
    }
    const triggerSQL = current.find(({ name }) => name === trigger)?.sql
    for (const column of newColumns)
      expect(triggerSQL).toContain(`OLD."${column}" IS NOT NEW."${column}"`)
    expect(history(db)).toEqual(before.history)
    expect(reviewRows(db)).toEqual(before.review)
    expect(integrationReviewRows(db)).toEqual(before.integrationReviews)
    const completionColumns = db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('runner_integration_reviews') WHERE name LIKE 'completion_%' ORDER BY cid",
      )
      .all()
      .map(({ name }) => name)
    expect(completionColumns).toEqual(["completion_json"])
  })
}

test("required startup upgrades genuine runner generation 23 before adoption reads and only once", async () => {
  await withLegacyDatabase(async (_path, info, before) => {
    const first = await prepareDatabase(info)
    let marker: ReturnType<typeof runnerMarker>
    try {
      expectInstalled(first.repository, before)
      await expectPreserved(first.repository, before)
      marker = first.repository.read(runnerMarker)
    } finally {
      first.close()
    }
    const second = await prepareDatabase(info)
    try {
      expectInstalled(second.repository, before)
      expect(second.repository.read(runnerMarker)).toEqual(marker)
      await expectPreserved(second.repository, before)
    } finally {
      second.close()
    }
  })
})

test("a late startup failure rolls back the generation-23 upgrade and retry installs it", async () => {
  await withLegacyDatabase(async (path, info, before) => {
    const repository = new TaskRepository(path, projectDirectory, { deferSchemaInstallation: true })
    try {
      expect(() =>
        installExtensions(repository, [
          ...requiredDatabaseSteps(info),
          {
            name: "fail-after-runner-upgrade",
            install(repo: TaskRepository) {
              expectInstalled(repo, before)
              throw new Error("injected after runner upgrade")
            },
          },
        ]),
      ).toThrow("injected after runner upgrade")
      expect(repository.read(legacyContents)).toEqual(before)
      const persisted = new Database(path, { readonly: true, strict: true })
      try {
        expect(legacyContents(persisted)).toEqual(before)
      } finally {
        persisted.close()
      }
      installRequiredDatabase(repository, info)
      expectInstalled(repository, before)
      await expectPreserved(repository, before)
    } finally {
      repository.close()
    }
  })
})
