import { expect, test } from "bun:test"
import {
  inspectionSnapshot,
  integrationReviewDefinition,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
  taskPhaseDefinition,
} from "./xstate-inspector.ts"

const row = (
  routeState: "checking" | "awaiting_packet" | "judging" | "passed" | "failed",
  failureCount = 0,
) => ({
  taskID: "PROJ-20",
  attemptID: "attempt-1",
  sessionID: "session-1",
  inputID: "input-1",
  routeState,
  failureCount,
  failureLimit: 5,
})

test("inspection payload strips authored packet and diagnostic values", () => {
  expect(inspectionSnapshot(row("awaiting_packet"))).toEqual({
    machine: "lazers-routed-completion",
    ...row("awaiting_packet"),
  })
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
