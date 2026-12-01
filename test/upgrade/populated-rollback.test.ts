import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareDatabase } from "../../src/core/load.ts"
import { TaskRepository, taskDatabasePath } from "../../src/storage.ts"
import { installExtensions } from "../../src/storage/installation/contract.ts"
import { requiredDatabaseSteps } from "../../src/storage/installation/required.ts"
import { legacyProjectDirectory, legacyProjectID, legacyTaskID } from "./fixtures/legacy-v0.2.1.ts"

// The committed fixture is small, deterministic and synthetic; never used for live databases.
function contents(db: Database) {
  const schema = db
    .query<{ name: string; type: string; sql: string | null }, []>(
      "SELECT name,type,sql FROM sqlite_master ORDER BY type,name",
    )
    .all()
  const tables = schema.filter(({ type }) => type === "table")
  return {
    schema,
    version: db.query("PRAGMA user_version").get(),
    rows: tables.map(({ name }) => ({
      name,
      rows: db
        .query(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
        .all()
        .map((row) => JSON.stringify(row))
        .sort(),
    })),
  }
}

test("late failure on populated published schema rolls back every row, then startup retries twice", async () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "lazers-populated-rollback-"))
  const path = taskDatabasePath(dataDirectory)
  try {
    copyFileSync(join(import.meta.dir, "fixtures/legacy-v0.2.1.sqlite"), path)
    const original = new Database(path, { strict: true })
    const before = contents(original)
    original.close()
    const repository = new TaskRepository(path, legacyProjectDirectory, {
      deferSchemaInstallation: true,
    })
    const info = {
      dataDirectory,
      projectDirectory: legacyProjectDirectory,
      projectID: legacyProjectID,
      options: {},
    }
    try {
      expect(() =>
        installExtensions(repository, [
          ...requiredDatabaseSteps(info),
          {
            name: "qualification-late-failure",
            install(repo: TaskRepository) {
              repo.atomic((db) => {
                db.query("UPDATE runner_attempts SET tool_count=tool_count+1 WHERE task_id=?").run(
                  legacyTaskID,
                )
              })
              throw new Error("injected populated upgrade failure")
            },
          },
        ]),
      ).toThrow("injected populated upgrade failure")
      expect(repository.read(contents)).toEqual(before)
    } finally {
      repository.close()
    }
    const rolledBack = new Database(path, { strict: true })
    expect(contents(rolledBack)).toEqual(before)
    rolledBack.close()

    let markers: unknown[] = []
    for (let startup = 0; startup < 2; startup++) {
      const prepared = await prepareDatabase(info)
      try {
        expect(prepared.repository.get(legacyTaskID)?.id).toBe(legacyTaskID)
        expect(prepared.repository.schemaDrift()).toMatchObject({
          missingTables: [],
          generationDrift: [],
        })
        const current = prepared.repository.read((db) =>
          db.query("SELECT * FROM schema_modules ORDER BY module").all(),
        )
        if (startup === 0) markers = current
        else expect(current).toEqual(markers)
        expect(
          prepared.repository.read((db) =>
            db.query("SELECT COUNT(*) AS count FROM runner_integration_reviews").get(),
          ),
        ).toEqual({ count: 0 })
      } finally {
        prepared.close()
      }
    }
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true })
  }
})
