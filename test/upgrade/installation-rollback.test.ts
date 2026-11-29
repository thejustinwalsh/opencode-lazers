import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  installExtensions,
  type InstallationParticipant,
} from "../../src/storage/installation/contract.ts"
import {
  installRequiredDatabase,
  requiredDatabaseSteps,
} from "../../src/storage/installation/required.ts"
import { TaskRepository, taskDatabasePath } from "../../src/storage.ts"

test("early and final startup failures roll back every module and retry on the shared connection", () => {
  for (const point of ["early", "final"] as const) {
    const root = mkdtempSync(join(tmpdir(), `lazers-upgrade-${point}-failure-`))
    const dataDirectory = join(root, "data")
    const projectDirectory = join(root, "project")
    mkdirSync(projectDirectory)
    const repository = new TaskRepository(taskDatabasePath(dataDirectory), projectDirectory, {
      deferSchemaInstallation: true,
    })
    const connection = repository.sharedConnection
    const db = connection.db
    const info = {
      projectDirectory,
      projectID: `upgrade-${point}-failure`,
      options: {},
    }
    const steps = requiredDatabaseSteps(info)
    const failure: InstallationParticipant = {
      name: `${point}-failure`,
      install: () => {
        throw new Error(`injected ${point} installer failure`)
      },
    }
    const failingSteps =
      point === "early" ? [...steps.slice(0, 1), failure, ...steps.slice(1)] : [...steps, failure]

    try {
      expect(() => installExtensions(repository, failingSteps)).toThrow(
        `injected ${point} installer failure`,
      )
      expect(repository.sharedConnection).toBe(connection)
      expect(repository.sharedConnection.db).toBe(db)
      expect(
        repository.read((database) =>
          database
            .query<{ name: string }, []>(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            )
            .all(),
        ),
      ).toEqual([])
      expect(repository.read((database) => database.query("PRAGMA user_version").get())).toEqual({
        user_version: 0,
      })
      expect(
        repository.read((database) =>
          database.query("SELECT name FROM sqlite_master WHERE name='schema_modules'").get(),
        ),
      ).toBeNull()

      // A leaked projection drain would run against rolled-back tables here.
      expect(() => repository.atomic(() => undefined)).not.toThrow()

      installRequiredDatabase(repository, info)
      expect(repository.sharedConnection.db).toBe(db)
      expect(repository.schemaDrift()).toMatchObject({
        missingTables: [],
        generationDrift: [],
      })
      expect(repository.read((database) => database.query("PRAGMA user_version").get())).toEqual({
        user_version: 10,
      })
      expect(
        repository.read((database) =>
          database
            .query(
              "SELECT name FROM sqlite_master WHERE type='table' AND name='code_review_symbol_indexes'",
            )
            .get(),
        ),
      ).toEqual({ name: "code_review_symbol_indexes" })
    } finally {
      repository.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
})
