import { expect, test } from "bun:test"
import { modelAssignmentsSource } from "../../src/streams/sources/models.ts"

test("selected native agent is addressable by the Models assignments producer", () => {
  const filter = modelAssignmentsSource.filter({
    sessionID: "session",
    projectDirectory: "/canonical",
    agentID: "custom-worker",
  })
  expect(filter.params).toContain("custom-worker")
})
