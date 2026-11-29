import { afterEach, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { prepareLandedComparisons, setupNativeConsumers } from "./native-consumers.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { sinceLandedHeadChoices } from "../../../src/code-review/ui/integrations/since-heads.ts"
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
