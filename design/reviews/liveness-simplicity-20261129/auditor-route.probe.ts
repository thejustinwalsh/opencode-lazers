// Read-only product probe; fixture data and Git repositories live under the OS temporary directory.
// Run as a temporary *.test.ts file from this directory with bun test --timeout 120000.
import { expect, test } from "bun:test"
import { fixture, runPlan, useRuntimeFixtureCleanup } from "../../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

test("a queued Auditor uses the current native agent route at dispatch", async () => {
  const f = fixture({
    shared: true,
    workerAgent: "auditor",
    personas: ["systems"],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const before = { providerID: "test-provider", id: "admitted-auditor" }
  const current = { providerID: "test-provider", id: "current-auditor" }
  f.host.workerModel = async () => before
  await runPlan(f)
  f.host.workerModel = async () => current
  await f.runtime.tick()
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const policy = JSON.parse(attempt.policy)
  console.log(JSON.stringify({ expected: current, actual: policy.model }))
  expect(policy.model).toEqual(current)
})
