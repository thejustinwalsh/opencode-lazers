import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuditHistory } from "../../src/audit/history.ts"
import { schemaModules } from "../../src/database-schema.ts"
import { prepareDatabase } from "../../src/core/load.ts"
import { ModelMappingStore } from "../../src/models/mapping-store.ts"
import { projectSettings } from "../../src/projects/settings.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { taskDatabasePath, TaskRepository } from "../../src/storage.ts"
import { InspectTrajectoryInput } from "../../src/trajectory/schema.ts"
import { inspectTrajectory } from "../../src/trajectory/read.ts"
import type { TrajectoryHost } from "../../src/trajectory/native.ts"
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
} from "./fixtures/legacy-v0.2.1.ts"

const fixturePath = join(import.meta.dir, "fixtures", "legacy-v0.2.1.sqlite")

function root(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix))
}

test("fresh startup installs all required schemas and repeat startup leaves module markers alone", async () => {
  const dataDirectory = root("lazers-upgrade-fresh-")
  try {
    const info = {
      dataDirectory,
      projectDirectory: dataDirectory,
      projectID: "fresh-upgrade-project",
      options: {},
    }
    const first = await prepareDatabase(info)
    const initial = first.repository.read((db) =>
      db
        .query<{ module: string; generation: number; installed_at: number }, []>(
          "SELECT module,generation,installed_at FROM schema_modules ORDER BY module",
        )
        .all(),
    )
    expect(first.repository.schemaDrift()).toMatchObject({
      missingTables: [],
      generationDrift: [],
    })
    const progress = first.repository.atomic((db) => {
      db.query(
        `UPDATE projection_state SET state='backfilling',phase=1,after=42,pages=3,last_error='fixture retry'
         WHERE name='task-events' AND scope=''`,
      ).run()
      return db
        .query<
          {
            name: string
            scope: string
            generation: number
            state: string
            phase: number
            after: number
            pages: number
            last_error: string | null
          },
          []
        >(
          `SELECT name,scope,generation,state,phase,after,pages,last_error
           FROM projection_state WHERE name='task-events' AND scope=''`,
        )
        .get()
    })
    expect(progress).toMatchObject({
      name: "task-events",
      state: "backfilling",
      phase: 1,
      after: 42,
      pages: 3,
      last_error: "fixture retry",
    })
    first.close()

    const second = await prepareDatabase(info)
    const repeated = second.repository.read((db) =>
      db
        .query<{ module: string; generation: number; installed_at: number }, []>(
          "SELECT module,generation,installed_at FROM schema_modules ORDER BY module",
        )
        .all(),
    )
    expect(repeated).toEqual(initial)
    expect(
      second.repository.read((db) =>
        db
          .query(
            `SELECT name,scope,generation,state,phase,after,pages,last_error
             FROM projection_state WHERE name='task-events' AND scope=''`,
          )
          .get(),
      ),
    ).toEqual(progress)
    expect(second.repository.schemaDrift()).toMatchObject({
      missingTables: [],
      generationDrift: [],
    })
    second.close()
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true })
  }
})

test("a genuine v0.2.1 database upgrades before reads without changing active history", async () => {
  const dataDirectory = root("lazers-upgrade-legacy-")
  try {
    const databasePath = taskDatabasePath(dataDirectory)
    copyFileSync(fixturePath, databasePath)

    const before = new Database(databasePath, { strict: true })
    expect(before.query("PRAGMA user_version").get()).toEqual({ user_version: 10 })
    for (const table of [
      "code_review_comparisons",
      "code_review_files",
      "code_review_symbol_indexes",
    ])
      expect(
        before.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table),
      ).toBeNull()
    const beforeTask = before
      .query<{ body: string }, [string, string]>(
        "SELECT body FROM tasks WHERE project_directory=? AND id=?",
      )
      .get(legacyProjectDirectory, legacyTaskID)
    const beforeAttempt = before
      .query<Record<string, unknown>, [string]>("SELECT * FROM runner_attempts WHERE id=?")
      .get(legacyAttemptID)
    before.close()

    const prepared = await prepareDatabase({
      dataDirectory,
      projectDirectory: legacyProjectDirectory,
      projectID: legacyProjectID,
      options: {},
    })
    const repository = prepared.repository
    try {
      const task = repository.get(legacyTaskID)
      expect(task?.id).toBe(legacyTaskID)
      expect(task?.provenance).toMatchObject({
        projectID: legacyProjectID,
        projectDirectory: legacyProjectDirectory,
        workspaceDirectory: legacyWorkspace,
        sessionID: "ses-v021-architect",
        startingRevision: { kind: "git", commit: legacyBaseCommit },
      })
      expect(task?.proposal.objective).toBe(
        "Preserve a genuine v0.2.1 active task through startup upgrade",
      )

      const runner = new RunnerStore(repository)
      expect(runner.plan(legacyPlanID)).toMatchObject({
        id: legacyPlanID,
        project_directory: legacyProjectDirectory,
        state: "running",
        model: JSON.stringify(legacyRoute),
      })
      const [attempt] = runner.attempts(legacyPlanID)
      expect(attempt).toMatchObject({
        id: legacyAttemptID,
        plan_id: legacyPlanID,
        project_directory: legacyProjectDirectory,
        task_id: legacyTaskID,
        number: 1,
        session_id: legacySessionID,
        message_id: legacyMessageID,
        workspace: legacyWorkspace,
        base_commit: legacyBaseCommit,
        policy: JSON.stringify({ agent: "lazers-implementor", model: legacyRoute }),
        state: "running",
        started_at: 1793448000000,
        token_count: 1250,
        tool_count: 3,
        retry_count: 0,
        cost: null,
      })

      const host: TrajectoryHost = {
        session: async (id) =>
          id === legacySessionID
            ? {
                id,
                projectID: legacyProjectID,
                parentID: "ses-v021-architect",
                model: legacyRoute,
                outcome: null,
                busy: true,
                time: {
                  created: 1793447999000,
                  updated: 1793448005000,
                  busy: 1793448000000,
                  idle: null,
                },
                tokens: { input: 80, output: 20, reasoning: 10, cache: { read: 0, write: 0 } },
                messages: [],
                messageStatus: "available",
                messageError: null,
              }
            : null,
      }
      const trajectory = await inspectTrajectory(
        runner,
        host,
        legacyProjectID,
        InspectTrajectoryInput.parse({ taskID: legacyTaskID, limit: 20 }),
        new Uint8Array(32).fill(9),
        { allEvents: true },
      )
      expect(trajectory.attempts).toContainEqual(
        expect.objectContaining({
          id: legacyAttemptID,
          sessionID: legacySessionID,
          state: "running",
          admittedModel: legacyRoute,
          observedCurrentModel: legacyRoute,
        }),
      )
      expect(trajectory.trajectory.events).toContainEqual(
        expect.objectContaining({
          attemptID: legacyAttemptID,
          sessionID: legacySessionID,
          text: "Preserve this v0.2.1 trajectory marker.",
        }),
      )

      const history = new AuditHistory(repository)
      expect(history.get(legacyAuditID)).toMatchObject({
        runID: legacyAuditID,
        taskID: legacyTaskID,
        planID: legacyPlanID,
        attemptID: legacyAttemptID,
        sessionID: legacySessionID,
      })
      expect(history.sections(legacyAuditID)).toEqual([
        {
          analysis: "fallow",
          report: {
            summary: { totalFlags: 1 },
            findings: [
              {
                findingID: "v021-finding",
                category: "complexity",
                path: "src/worker.ts",
              },
            ],
          },
          error: null,
          capturedAt: 1793448001000,
        },
      ])
      expect(
        new ModelMappingStore(repository).current({ scope: "project" }, "systems"),
      ).toMatchObject({
        revision: 4,
        route: legacyRoute,
      })
      expect(projectSettings(repository, "synthetic-v0.2.1-settings").limit).toBe(7)
      expect(
        repository.read((db) =>
          db
            .query<{ body: string }, [string, string]>(
              "SELECT body FROM tasks WHERE project_directory=? AND id=?",
            )
            .get(legacyProjectDirectory, legacyTaskID),
        )?.body,
      ).toBe(beforeTask?.body)
      expect(
        repository.read((db) =>
          db
            .query<Record<string, unknown>, [string]>("SELECT * FROM runner_attempts WHERE id=?")
            .get(legacyAttemptID),
        ),
      ).toEqual(beforeAttempt)
      expect(repository.schemaDrift()).toMatchObject({
        missingTables: [],
        generationDrift: [],
      })

      const markers = repository.read((db) =>
        db
          .query<{ module: string; generation: number; installed_at: number }, []>(
            "SELECT module,generation,installed_at FROM schema_modules ORDER BY module",
          )
          .all(),
      )
      prepared.close()

      const repeated = await prepareDatabase({
        dataDirectory,
        projectDirectory: legacyProjectDirectory,
        projectID: legacyProjectID,
        options: {},
      })
      expect(
        repeated.repository.read((db) =>
          db
            .query<{ module: string; generation: number; installed_at: number }, []>(
              "SELECT module,generation,installed_at FROM schema_modules ORDER BY module",
            )
            .all(),
        ),
      ).toEqual(markers)
      expect(repeated.repository.get(legacyTaskID)?.id).toBe(legacyTaskID)
      repeated.close()
    } finally {
      prepared.close()
    }
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true })
  }
})

test("future late-module generations fail before earlier modules commit, then retry cleanly", async () => {
  const dataDirectory = root("lazers-upgrade-future-")
  const projectDirectory = root("lazers-upgrade-future-project-")
  try {
    const path = taskDatabasePath(dataDirectory)
    const repository = new TaskRepository(path, projectDirectory)
    repository.atomic((db) => {
      db.query(
        "INSERT INTO schema_modules(module,generation,tables_json,installed_at) VALUES(?,?,?,?)",
      ).run("code-review-symbols", schemaModules["code-review-symbols"].generation + 1, "[]", 1)
    })
    repository.close()

    const info = {
      dataDirectory,
      projectDirectory,
      projectID: "future-module-project",
      options: {},
    }
    await expect(prepareDatabase(info)).rejects.toThrow(
      `Unsupported LAZERS schema module code-review-symbols generation ${
        schemaModules["code-review-symbols"].generation + 1
      }`,
    )
    const blocked = new Database(path, { strict: true })
    expect(
      blocked
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='context_repo_snapshots'",
        )
        .get(),
    ).toBeNull()
    expect(
      blocked
        .query(
          "SELECT generation,installed_at FROM schema_modules WHERE module='code-review-symbols'",
        )
        .get(),
    ).toEqual({
      generation: schemaModules["code-review-symbols"].generation + 1,
      installed_at: 1,
    })
    blocked.close()

    const repair = new Database(path, { strict: true })
    repair.query("DELETE FROM schema_modules WHERE module='code-review-symbols'").run()
    repair.close()
    const retried = await prepareDatabase(info)
    expect(
      retried.repository.read((db) =>
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='context_repo_snapshots'",
          )
          .get(),
      ),
    ).toEqual({ name: "context_repo_snapshots" })
    retried.close()
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true })
    rmSync(projectDirectory, { recursive: true, force: true })
  }
})
