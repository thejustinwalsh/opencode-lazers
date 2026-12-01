import { expect, test } from "bun:test"
import { fixture } from "../delivery/fixture.ts"
import { nativeMeasurements } from "./economics.fixture.ts"
import { quoteIndex } from "./prices.fixture.ts"
import { TaskRepository } from "../../../src/storage.ts"
import { reconcileEvaluation } from "../../../src/gambits/evaluation/collect.ts"
import type { ManagedUsageIndexReader } from "../../../src/models/managed-usage-valuation.ts"
import { ensureTranscriptMetaSchema } from "../../../src/transcript-meta/schema.ts"

test("Builder and parent valuation is budgeted, resumes across restart and reuses settled facts", async () => {
  const f = await fixture()
  ensureTranscriptMetaSchema(f.repository)
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  f.gambits.moveRun(f.run.id, "completed", {})
  const history = 105
  const slices = Math.ceil((history + 1) / 8)
  for (let i = 0; i < history; i++) {
    const run = f.gambits.createRun({
      projectKey: f.projectKey,
      inventoryID: f.run.inventoryID,
      purpose: "review",
      parentSessionID: `builder-parent-${i}`,
      sessionID: `builder-${i}`,
      messageID: `builder-input-${i}`,
      route: f.run.route,
      inputHash: `inventory-${i}`,
      inventorySpan: { startedAt: 0, endedAt: 0 },
    })
    f.gambits.moveRun(run.id, "waiting-capacity", {})
    f.gambits.moveRun(run.id, "creating", {})
    f.gambits.moveRun(run.id, "running", {})
    nativeMeasurements(f.repository, run.sessionID, run.messageID, {
      builder: true,
      input: 2,
      duration: 4,
    })
    nativeMeasurements(f.repository, run.parentSessionID, "builder-report", {
      input: 2,
      duration: 4,
      parentID: null,
      reportChildren: [run.sessionID],
    })
    f.gambits.moveRun(run.id, "completed", {})
  }
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  let priced = 0
  let index = quoteIndex()
  const readIndex: ManagedUsageIndexReader = async (routes) => {
    if (routes.length) priced++
    return { index, freshness: "current" }
  }
  const cursor = () =>
    f.repository.read((db) =>
      db
        .query<{ after: number; done: number }, [string]>(
          `SELECT builder_after AS after, builder_completed=builder_revision AS done
     FROM gambit_evaluation_cursor WHERE project_key=?`,
        )
        .get(f.projectKey)!,
    )
  const builderSources = () =>
    f.repository.read((db) =>
      db
        .query<{ n: number; money: number }, [string]>(
          `SELECT COUNT(*) AS n,SUM(s.money) AS money FROM gambit_economic_current c
     JOIN gambit_economic_sources s ON s.sequence=c.sequence
     WHERE c.project_key=? AND s.task_id IS NULL`,
        )
        .get(f.projectKey)!,
    )
  const tick = async (repo = f.repository) => {
    priced = 0
    const rows = builderSources().n
    await reconcileEvaluation(repo, f.projectKey, Date.now(), readIndex)
    expect(priced).toBeLessThanOrEqual(16)
    expect(builderSources().n - rows).toBeLessThanOrEqual(16)
  }
  await tick()
  expect(cursor()).toMatchObject({ done: 0 })
  expect(cursor().after).toBeGreaterThan(0)
  expect(builderSources().n).toBe(15)
  const reopened = new TaskRepository(f.repository.path, f.repository.projectDirectory)
  try {
    await tick(reopened)
    expect(builderSources().n).toBe(31)
    for (let i = 2; i < slices; i++) await tick(reopened)
    expect(cursor()).toEqual({ after: 0, done: 1 })
    expect(builderSources()).toEqual({ n: 1 + history * 2, money: history * 12 })
  } finally {
    reopened.close()
  }
  await tick()
  expect(priced).toBe(0)

  nativeMeasurements(f.repository, "builder-0", "builder-input-0", {
    builder: true,
    input: 3,
    duration: 5,
  })
  expect(cursor().done).toBe(0)
  await tick()
  expect(priced).toBe(1)
  for (let i = 1; i < slices; i++) {
    await tick()
    expect(priced).toBe(0)
  }
  expect(builderSources().money).toBe(history * 12 + 1)
  index = quoteIndex(2)
  await tick()
  expect(cursor().done).toBe(0)
  for (let i = 1; i < slices; i++) await tick()
  expect(builderSources().money).toBe((history * 12 + 1) * 2)
  expect(cursor()).toEqual({ after: 0, done: 1 })
})
