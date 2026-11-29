import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ensureProjectOverviewSchema,
  projectOverviewProjection,
} from "../../src/projects/overview-store.ts"
import { acquirePresence } from "../../src/projects/presence.ts"
import { registerProject } from "../../src/project-key.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { TaskRepository } from "../../src/storage.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

test("the setup-summary generation upgrade backfills rows and keeps live project presence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-project-setup-upgrade-"))
  const projectPath = join(directory, "alpha")
  const repository = new TaskRepository(join(directory, "tasks.sqlite"), projectPath)
  new RunnerStore(repository)
  ensureProjectOverviewSchema(repository)
  const project = await registerProject(repository, {
    directory: projectPath,
    opencodeProjectID: "setup-upgrade",
  })
  // A core loaded before the reload holds the root; a reload builds the new core first.
  const presence = acquirePresence(repository, projectPath)
  cleanups.push(() => {
    presence.release()
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const presenceRows = () =>
    repository.read((db) =>
      db.query<{ path: string }, []>("SELECT path FROM project_presence").all(),
    )
  expect(presenceRows()).toEqual([{ path: projectPath }])

  // The stored module predates the setup columns: the next start reinstalls it.
  repository.atomic((db) =>
    db.query("UPDATE schema_modules SET generation=1 WHERE module='project-overview'").run(),
  )
  ensureProjectOverviewSchema(repository)
  ensureProjectOverviewSchema(repository)

  expect(presenceRows()).toEqual([{ path: projectPath }])
  // The projection owner reruns its registered backfill after the reinstall reset its state.
  repository.atomic((db) => projectOverviewProjection.backfill[0]!.page(db, "", 0))
  const row = repository.read((db) =>
    db
      .query<{ setup_state: string; setup_proof_total: number }, [string]>(
        "SELECT setup_state,setup_proof_total FROM project_overview WHERE key=?",
      )
      .get(project.key),
  )
  expect(row).toEqual({ setup_state: "no-profile", setup_proof_total: 0 })
})
