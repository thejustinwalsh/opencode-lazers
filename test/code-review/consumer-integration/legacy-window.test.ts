import { expect, test } from "bun:test"
import { rmSync } from "node:fs"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { setupNativeConsumers } from "./native-consumers.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"

test("registered windows include transition-only uncertain integration history", async () => {
  const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
  const pools: ReaderPool[] = []
  const streamServices: StreamsService[] = []
  try {
    const fixture = makeCodeReviewFixture(resources)
    fixture.runner.record(fixture.planID, fixture.taskID, "TASK_INTEGRATION_RECORDED", {
      artifact: fixture.first,
      head: fixture.second,
    })
    const { transport } = setupNativeConsumers(fixture, { pools, streamServices })
    const signal = new AbortController().signal
    const reader = transport.integrations!.pages(fixture.taskID, signal, 50)
    try {
      const page = await reader.next()
      const legacy = page.rows
        .map((row) => CodeReviewIntegrationSchema.parse(row.integration_json))
        .find((row) => row.lineage === "uncertain")
      expect(legacy).toMatchObject({
        target: null,
        taskID: fixture.taskID,
        targetAfterRevision: fixture.second,
        sourceArtifactRevision: fixture.first,
      })
      expect(
        (await transport.integrations!.resolve(fixture.taskID, legacy!.id, signal)).comparison
          .available,
      ).toBe(false)
    } finally {
      await reader.close()
    }
  } finally {
    for (const service of streamServices) service.dispose()
    for (const pool of pools) await pool.close()
    for (const repository of resources.repositories) repository.close()
    for (const root of resources.roots) rmSync(root, { recursive: true, force: true })
  }
})
