import { afterEach, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import type { Database } from "bun:sqlite"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { sinceLandedHeadChoices } from "../../../src/code-review/ui/integrations/since-heads.ts"
import { anchorQuery, findSource, slideQuery, windowQuery } from "../../../src/streams/source.ts"
import "../../../src/streams/sources/code-review-integrations.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"
import { prepareLandedComparisons, setupNativeConsumers } from "./native-consumers.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const pools: ReaderPool[] = []
const streamServices: StreamsService[] = []
afterEach(async () => {
  for (const service of streamServices.splice(0)) service.dispose()
  for (const pool of pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("registered expression-index paging does constant work across large timestamp ties", () => {
  const fixture = makeCodeReviewFixture(resources)
  const source = findSource("codeReview.integrations")!
  let evaluations = 0
  fixture.repository.read((db) =>
    db.function("measure_landing_row", (integrationID: string) => {
      evaluations++
      return integrationID ? 1 : 0
    }),
  )
  // Count rows considered by the actual source and query builder, without wall-clock thresholds.
  const measured = {
    ...source,
    filter(input: never) {
      const filter = source.filter(input)
      return { ...filter, where: `(${filter.where}) AND measure_landing_row(integration_id)` }
    },
  }
  const filter = { taskID: fixture.taskID, projectDirectory: fixture.projectDirectory }
  const id = (value: number) =>
    `00000000-0000-4000-8000-${(value + 1_000_000).toString(16).padStart(12, "0")}`
  let populated = 0
  for (const count of [100, 100_000]) {
    fixture.repository.atomic((db) => {
      const insert = db.query(`INSERT INTO task_events
        (project_directory,task_id,plan_id,sort_at,sort_key,kind,origin,event,payload)
        VALUES(?,?,?,20,?,'transition',?,'TASK_INTEGRATION_RECORDED','{}')`)
      for (let number = populated + 1; number <= count; number++) {
        const origin = `tr:${number + 1_000_000}`
        insert.run(fixture.projectDirectory, fixture.taskID, fixture.planID, origin, origin)
      }
    })
    populated = count
    for (const side of ["after", "before"] as const) {
      const query = slideQuery(measured, {
        filter,
        order: "created",
        side,
        edge: [20, id(side === "after" ? 0 : count + 1)],
        limit: 10,
        offset: 5,
        window: 10,
      })
      evaluations = 0
      const rows = fixture.repository.read((db) =>
        db
          .query<{ integration_id: string }, (string | number | bigint | null)[]>(query.query.sql)
          .all(...query.query.params),
      )
      expect(rows).toHaveLength(10)
      expect(rows[0]!.integration_id).toBe(id(side === "after" ? 6 : count - 5))
      expect(evaluations).toBeGreaterThanOrEqual(10)
      expect(evaluations).toBeLessThanOrEqual(30)
    }
  }
})

test("retained timestamp ties span bounded registered pages and a later reviewed baseline", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const landed = await prepareLandedComparisons(fixture)
  const ids: string[] = []
  const oldPlanID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  const copyRow = (db: Database, table: string, changed: Record<string, string>) => {
    const columns = db
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((column) => column.name)
    const values = columns.map((name) => (name in changed ? "?" : name))
    db.query(
      `INSERT INTO ${table}(${columns.join(",")}) SELECT ${values.join(",")} FROM ${table}
       WHERE ${table === "runner_plans" ? "id" : "plan_id"}=?`,
    ).run(
      ...columns.filter((name) => name in changed).map((name) => changed[name]!),
      fixture.planID,
    )
  }
  fixture.repository.atomic((db) => {
    // An older plan of the same task, whose node has since gone (SQLite keeps a node with attempts).
    copyRow(db, "runner_plans", { id: oldPlanID })
    copyRow(db, "runner_nodes", { plan_id: oldPlanID, spec_revision: "2" })
    const insert = db.query<{ id: number }, [string, string, string]>(
      `INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at)
       VALUES(?,?,1,'TASK_INTEGRATION_RECORDED',?,20) RETURNING id`,
    )
    for (let index = 0; index < 270; index++) {
      const row = insert.get(
        oldPlanID,
        fixture.taskID,
        JSON.stringify({
          artifact: fixture.first,
          head: fixture.second,
        }),
      )!
      ids.push(`00000000-0000-4000-8000-${row.id.toString(16).padStart(12, "0").slice(-12)}`)
    }
    insert.get(oldPlanID, fixture.taskID, JSON.stringify({ targetID: "modern-only" }))
    insert.get(oldPlanID, fixture.taskID, "not JSON")
    db.query("DELETE FROM runner_nodes WHERE plan_id=? AND task_id=?").run(
      oldPlanID,
      fixture.taskID,
    )
    for (const [id, at] of [
      [landed.baseRecord.id, 30],
      [landed.headRecord.id, 40],
    ] as const)
      db.query(
        `UPDATE code_review_integrations
        SET created_at=?,integration_json=json_set(integration_json,'$.createdAt',?)
        WHERE integration_id=?`,
      ).run(at, at, id)
  })
  const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
  const signal = new AbortController().signal
  const reader = transport.integrations!.pages(fixture.taskID, signal, 50)
  const seen: string[] = []
  let pages = 0
  let lastRows: ReturnType<typeof CodeReviewIntegrationSchema.parse>[] = []
  try {
    for (;;) {
      const page = await reader.next()
      expect(page.rows.length).toBeLessThanOrEqual(50)
      lastRows = page.rows.map((row) => CodeReviewIntegrationSchema.parse(row.integration_json))
      seen.push(...lastRows.map((row) => row.id))
      pages++
      if (!page.hasMore) break
      if (pages > 6) throw new Error("Registered keysets did not advance")
    }
    expect(pages).toBe(6)
    const order = [...ids, landed.baseRecord.id, landed.headRecord.id]
    // Five disjoint windows, then a full window at the end: nothing skipped, nothing out of order.
    expect(seen.slice(0, 250)).toEqual(order.slice(0, 250))
    expect(seen.slice(250)).toEqual(order.slice(-50))
    const baseline = await transport.integrations!.baseline(
      fixture.taskID,
      landed.base.comparison.identity.comparisonID,
      signal,
    )
    expect(baseline?.id).toBe(landed.baseRecord.id)
    const reviewed = await transport.markReviewed(
      landed.base.comparison,
      "retained-pages-review",
      signal,
    )
    const heads = await sinceLandedHeadChoices({
      taskID: fixture.taskID,
      baseComparisonID: reviewed.comparisonID,
      baselines: [reviewed],
      integrations: [baseline!, ...lastRows.filter((row) => row.id !== baseline!.id)],
      transport: transport.integrations!,
      signal,
    })
    expect(heads.map((head) => head.value)).toEqual([`integration:${landed.headRecord.id}`])
  } finally {
    await reader.close()
  }

  const source = findSource("codeReview.integrations")!
  const filter = { taskID: fixture.taskID, projectDirectory: fixture.projectDirectory }
  const deep = [20, ids[229]!]
  const query = windowQuery(source, {
    filter,
    order: "created",
    anchor: { values: deep, place: "start" },
    window: 10,
  })
  const explain = (sql: string, params: (string | number | bigint | null)[]) =>
    fixture.repository.read((db) =>
      db
        .query<{ id: number; parent: number; detail: string }, (string | number | bigint | null)[]>(
          `EXPLAIN QUERY PLAN ${sql}`,
        )
        .all(...params),
    )
  const details = (sql: string, params: (string | number | bigint | null)[]) =>
    explain(sql, params)
      .map((row) => row.detail)
      .join("\n")
  const nodes = explain(query.rows.sql, query.rows.params)
  const plan = nodes.map((row) => row.detail).join("\n")
  expect(plan).toContain("MERGE (UNION ALL)")
  const lines = plan.split("\n")
  // Every read of either history is a seek past the edge; none walks a task's landings.
  const reads = lines.filter((line) => /^(SEARCH|SCAN) [ie]\b/.test(line))
  expect(reads).toHaveLength(4)
  for (const read of reads)
    expect(read).toMatch(
      /^SEARCH (i USING INDEX code_review_integrations_task_page|e USING INDEX task_events_retained_landing) \(project_directory=\? AND task_id=\? AND /,
    )
  expect(reads[3]).toMatch(/<expr>=\? AND <expr>>\?\)$/)
  // Sorting a whole timestamp tie is unbounded too. Only bounded outer merge inputs and
  // the independent modern target-membership projection may require temporary ordering.
  const legacyParents = new Set(
    nodes.filter((row) => /^SEARCH e\b/.test(row.detail)).map((row) => row.parent),
  )
  expect(
    nodes.some(
      (row) => legacyParents.has(row.parent) && /USE TEMP B-TREE FOR ORDER BY/.test(row.detail),
    ),
  ).toBe(false)
  for (const side of ["before", "after"] as const) {
    const probe = query[side](deep)
    expect(details(probe.sql, probe.params)).toMatch(
      /task_events_retained_landing \(.*<expr>=\? AND <expr>[<>]\?\)/,
    )
  }
  const anchor = anchorQuery(source, { filter, order: "created", key: deep })
  expect(details(anchor.sql, anchor.params)).toMatch(
    /task_events_retained_landing \(.*<expr>=\? AND <expr>=\?\)/,
  )
})
