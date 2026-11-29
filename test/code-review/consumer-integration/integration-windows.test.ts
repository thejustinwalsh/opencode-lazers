import { afterEach, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { prepareLandedComparisons, setupNativeConsumers } from "./native-consumers.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { CodeReviewIntegrationTargetStore } from "../../../src/code-review/integrations/target-store.ts"
import { sinceLandedHeadChoices } from "../../../src/code-review/ui/integrations/since-heads.ts"
import { integrationWindowRef } from "../../../src/streams/sources/code-review-integrations-ref.ts"
import { base64ToBytes } from "../../../src/streams/gui.ts"
import { readFrame } from "../../../src/streams/frame.ts"
import { ensureTaskEventsSchema } from "../../../src/events/task-events-schema.ts"
import { CodeReviewIntegrationStore } from "../../../src/code-review/integrations/store.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const pools: ReaderPool[] = []
const streamServices: StreamsService[] = []

afterEach(async () => {
  for (const service of streamServices.splice(0)) service.dispose()
  for (const pool of pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("a legacy landing outlives its plan node in the projection and the registered window", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const otherID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  fixture.repository.insert({ ...fixture.repository.get(fixture.taskID)!, id: otherID })
  ensureTaskEventsSchema(fixture.repository)
  fixture.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_nodes(plan_id,task_id,spec_revision,ordinal,state,version,reason,artifact,snapshot,machine_version)
     SELECT plan_id,?,spec_revision,ordinal+1,state,version,reason,artifact,snapshot,machine_version
     FROM runner_nodes WHERE plan_id=? AND task_id=?`,
      )
      .run(otherID, fixture.planID, fixture.taskID),
  )
  fixture.runner.record(fixture.planID, otherID, "TASK_INTEGRATION_RECORDED", {
    artifact: fixture.first,
    head: fixture.second,
  })
  const projectedForOther = () =>
    fixture.repository.read((db) =>
      db
        .query("SELECT origin FROM task_events WHERE project_directory=? AND task_id=? AND event=?")
        .all(fixture.projectDirectory, otherID, "TASK_INTEGRATION_RECORDED"),
    )
  expect(projectedForOther()).toHaveLength(1)
  fixture.repository.atomic((db) =>
    db.query("DELETE FROM runner_nodes WHERE plan_id=? AND task_id=?").run(fixture.planID, otherID),
  )
  const actual = new CodeReviewIntegrationStore(fixture.repository).integrations(otherID, 10)
  expect(actual.integrations).toHaveLength(1)
  expect(projectedForOther()).toHaveLength(1)
  const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
  const reader = transport.integrations!.pages(otherID, new AbortController().signal, 50)
  try {
    const page = await reader.next()
    expect(page.rows.map((row) => CodeReviewIntegrationSchema.parse(row.integration_json))).toEqual(
      actual.integrations,
    )
  } finally {
    await reader.close()
  }
})

test("only landings outlive a plan node; its other transitions leave the projection", () => {
  const fixture = makeCodeReviewFixture(resources)
  const otherID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  fixture.repository.insert({ ...fixture.repository.get(fixture.taskID)!, id: otherID })
  fixture.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_nodes(plan_id,task_id,spec_revision,ordinal,state,version,reason,artifact,snapshot,machine_version)
     SELECT plan_id,?,spec_revision,ordinal+1,state,version,reason,artifact,snapshot,machine_version
     FROM runner_nodes WHERE plan_id=? AND task_id=?`,
      )
      .run(otherID, fixture.planID, fixture.taskID),
  )
  fixture.runner.record(fixture.planID, otherID, "NOTE", { reason: "not a landing" })
  fixture.runner.record(fixture.planID, otherID, "TASK_INTEGRATION_RECORDED", {
    artifact: fixture.first,
    head: fixture.second,
  })
  fixture.repository.atomic((db) =>
    db.query("DELETE FROM runner_nodes WHERE plan_id=? AND task_id=?").run(fixture.planID, otherID),
  )
  expect(
    fixture.repository.read((db) =>
      db.query("SELECT event FROM task_events WHERE task_id=?").all(otherID),
    ),
  ).toEqual([{ event: "TASK_INTEGRATION_RECORDED" }])
  // The landing still goes with its own transition (retention, a removed plan history).
  fixture.repository.atomic((db) =>
    db.query("DELETE FROM runner_transitions WHERE task_id=?").run(otherID),
  )
  expect(
    fixture.repository.read((db) =>
      db.query("SELECT event FROM task_events WHERE task_id=?").all(otherID),
    ),
  ).toEqual([])
})

test("stream rows reflect current canonical target", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const landed = await prepareLandedComparisons(fixture)
  const targets = new CodeReviewIntegrationTargetStore(fixture.repository)
  fixture.repository.atomic((db) =>
    targets.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [fixture.taskID, landed.baseRecord.target!.taskIDs[1]!],
      branch: "feature/changes",
      baseBranch: "main",
      baseRevision: fixture.base,
      expectedHead: fixture.second,
      currentHead: fixture.second,
      pullRequest: { id: "pr-99", number: 99, url: "https://example.invalid/pull/99", title: null },
    }),
  )
  const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
  const signal = new AbortController().signal
  const reader = transport.integrations!.pages(fixture.taskID, signal, 50)
  try {
    const page = await reader.next()
    const rows = page.rows.map((row) => CodeReviewIntegrationSchema.parse(row.integration_json))
    expect(rows.find((row) => row.id === landed.baseRecord.id)?.target?.pullRequest?.number).toBe(
      99,
    )
  } finally {
    await reader.close()
  }
})

test("an open registered window refreshes when canonical target metadata changes", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const landed = await prepareLandedComparisons(fixture)
  const notification = Promise.withResolvers<void>()
  const { streams, pool } = setupNativeConsumers(fixture, { pools, streamServices }, () =>
    notification.resolve(),
  )
  const open = await streams.open({
    stream: "target-update",
    source: integrationWindowRef.name,
    filter: { taskID: fixture.taskID, scope: { kind: "session", sessionID: "ses_review" } },
    order: "created",
    window: 10,
  })
  const decoded = (data: string) => {
    const bytes = base64ToBytes(data)
    return readFrame(bytes.buffer, bytes.byteOffset, integrationWindowRef.columns)
  }
  expect(
    CodeReviewIntegrationSchema.parse(decoded(open.data).row(0).integration_json).target
      ?.pullRequest?.number,
  ).toBe(42)
  const targets = new CodeReviewIntegrationTargetStore(fixture.repository)
  fixture.repository.atomic((db) =>
    targets.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: landed.baseRecord.target!.taskIDs,
      branch: "feature/changes",
      baseBranch: "main",
      baseRevision: fixture.base,
      expectedHead: fixture.second,
      currentHead: fixture.second,
      pullRequest: {
        id: "pr-live",
        number: 100,
        url: "https://example.invalid/pull/100",
        title: null,
      },
    }),
  )
  pool.revision(100, ["code_review_integration_targets"])
  await Promise.race([
    notification.promise,
    Bun.sleep(3000).then(() => {
      throw new Error("target refresh did not notify")
    }),
  ])
  const refreshed = await streams.read({ stream: "target-update" })
  expect(
    CodeReviewIntegrationSchema.parse(decoded(refreshed.data).row(0).integration_json).target
      ?.pullRequest?.number,
  ).toBe(100)
  streams.close({ stream: "target-update" })
})

test("registered integration windows advance without retaining preceding rows", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const landed = await prepareLandedComparisons(fixture)
  const thirdID = "11111111-1111-4111-8111-111111111111"
  const third = CodeReviewIntegrationSchema.parse({
    ...landed.headRecord,
    id: thirdID,
    createdAt: 11,
  })
  fixture.repository.atomic((db) =>
    db
      .query(
        `INSERT INTO code_review_integrations
      (project_directory,integration_id,target_id,task_id,created_at,integration_json)
      VALUES(?,?,?,?,?,?)`,
      )
      .run(
        fixture.projectDirectory,
        third.id,
        third.target!.id,
        third.taskID,
        third.createdAt,
        JSON.stringify(third),
      ),
  )
  const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
  const signal = new AbortController().signal
  const reader = transport.integrations!.pages(fixture.taskID, signal, 1)
  try {
    const first = await reader.next()
    const second = await reader.next()
    const thirdPage = await reader.next()
    expect(first.rows.map((row) => row.integration_id)).toEqual([thirdID])
    expect(first.rows[0]!.integration_json).toMatchObject({ id: thirdID })
    expect(first.hasMore).toBe(true)
    expect(second.rows.map((row) => row.integration_id)).toEqual([landed.baseRecord.id])
    expect(second.hasMore).toBe(true)
    expect(thirdPage.rows.map((row) => row.integration_id)).toEqual([landed.headRecord.id])
    expect(thirdPage.hasMore).toBe(false)
    const base = await transport.integrations!.baseline(
      fixture.taskID,
      landed.base.comparison.identity.comparisonID,
      signal,
    )
    expect(base).toMatchObject({ id: landed.baseRecord.id })
    const reviewed = await transport.markReviewed(landed.base.comparison, "window-review", signal)
    const heads = await sinceLandedHeadChoices({
      taskID: fixture.taskID,
      baseComparisonID: reviewed.comparisonID,
      baselines: [reviewed],
      integrations: [base!, CodeReviewIntegrationSchema.parse(thirdPage.rows[0]!.integration_json)],
      transport: transport.integrations!,
      signal,
    })
    expect(heads.map((head) => head.value)).toEqual([`integration:${landed.headRecord.id}`])
  } finally {
    await reader.close()
  }
  const foreign = transport.integrations!.pages("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", signal, 1)
  try {
    await expect(foreign.next()).rejects.toThrow("Review task is unavailable in this project")
  } finally {
    await foreign.close()
  }
})
