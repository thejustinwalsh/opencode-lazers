import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../../src/storage.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { asLegacyHistory } from "../../src/runner/identity.fixture.ts"
import { backfillPage, transitionKeys } from "../../src/runner/identity-backfill.ts"
import { createKeyIndexes, retireTextKeyIndex } from "../../src/runner/transition-indexes.ts"
import { ensureTaskEventsSchema } from "../../src/events/task-events-schema.ts"
import { taskEventsProjection } from "../../src/events/task-events-refresh.ts"
import { startProjection } from "../../src/projections/owner.ts"

const name = "task_events_retained_landing"

test("retained landings and their index survive old, keyed, text-retired and reopened histories", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-retained-index-"))
  const path = join(root, "tasks.sqlite")
  let repository = new TaskRepository(path, root)
  const present = () =>
    repository.read((db) =>
      db.query("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name),
    )
  const landings = () =>
    repository.read((db) =>
      db
        .query("SELECT task_id,payload FROM task_events WHERE event=?")
        .all("TASK_INTEGRATION_RECORDED"),
    )
  const landed = [{ task_id: "t", payload: "{}" }]
  try {
    await new RunnerStore(repository).transitionIndexes
    expect(present()).not.toBeNull()
    repository.atomic((db) => {
      db.exec(
        "INSERT INTO runner_plans(id,project_directory,owner,revision,version,state,body) VALUES('p','d','o',1,1,'queued','{}')",
      )
      db.exec(
        "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES('p','t',1,'TASK_INTEGRATION_RECORDED','{}',1)",
      )
    })
    expect(landings()).toEqual(landed)
    asLegacyHistory(repository)
    // A database stored before the index, with the landing an older derivation dropped.
    repository.atomic((db) => {
      db.exec(`DROP INDEX ${name}`)
      db.exec("DELETE FROM task_events")
      db.exec("DELETE FROM projection_state WHERE name='task-events'")
      db.exec(
        "INSERT INTO projection_state(name,scope,generation,state,updated_at) VALUES('task-events','',1,'ready',1)",
      )
    })
    ensureTaskEventsSchema(repository)
    expect(present()).not.toBeNull()
    const projection = startProjection(path, root, taskEventsProjection, {
      pacing: {
        startMs: 60_000,
        quiet: { sliceMs: 1, waitMs: 1 },
        busy: { sliceMs: 1, waitMs: 1 },
        retryMs: 60_000,
      },
    })
    await projection.owner.settle()
    projection.release()
    expect(landings()).toEqual(landed)
    repository.atomic((db) => {
      while (!backfillPage(db, "runner_transitions").done) {
        /* Key every page, then move to indexing. */
      }
      createKeyIndexes(db, "runner_transitions")
      transitionKeys(db, "runner_transitions", "keyed")
      while (retireTextKeyIndex(db, "runner_transitions")) {
        /* Retire through the existing lifecycle. */
      }
      transitionKeys(db, "runner_transitions", "text-retired")
    })
    expect(present()).not.toBeNull()
    expect(landings()).toEqual(landed)
    repository.close()
    repository = new TaskRepository(path, root)
    await new RunnerStore(repository).transitionIndexes
    expect(present()).not.toBeNull()
    expect(landings()).toEqual(landed)
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
})
