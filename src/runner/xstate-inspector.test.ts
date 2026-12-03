import { expect, test } from "bun:test"
import {
  integrationReviewDefinition,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
  taskPhaseDefinition,
} from "./xstate-inspector.ts"

test("inspection payload strips authored packet and diagnostic values", () => {
  expect(sanitizeInspectionEvent({ type: "SUBMIT_PACKET", packet: "private text" })).toEqual({
    type: "SUBMIT_PACKET",
  })
  expect(
    sanitizeInspectionContext({ failures: 2, failureLimit: 5, packet: "private text" }),
  ).toEqual({
    failures: 2,
    failureLimit: 5,
  })
})

test("inspection exposes the runtime task and integration machines", () => {
  expect(JSON.parse(taskPhaseDefinition).id).toBe("lazers-task-phase")
  expect(JSON.parse(integrationReviewDefinition).id).toBe("lazers-integration-review")
})
