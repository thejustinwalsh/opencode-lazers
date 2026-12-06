import { expect, test } from "bun:test"
import { TaskHandoffSchema } from "../tasks/handoff-contract.ts"
import { renderTaskHandoff } from "./task-handoff-view.ts"

const taskID = "00000000-0000-4000-8000-000000000001"
const attemptID = "00000000-0000-4000-8000-000000000002"
const reviewID = "00000000-0000-4000-8000-000000000003"

test("task handoffs preserve complete authored results and review reports", () => {
  const long = "x".repeat(8_000)
  const evidence = Array.from({ length: 40 }, (_, index) => `evidence-${index}-${long}`)
  const handoff = TaskHandoffSchema.parse({
    binding: {
      taskID,
      architectSessionID: "architect-session",
      phase: "available",
      operationID: null,
      sessionID: "worker-session",
      role: "implementor",
      completion: {
        routeState: "passed",
        failureCount: 1,
        failureLimit: 5,
        feedback: long,
      },
    },
    taskState: "accepted",
    planState: "running",
    reason: long,
    lastFailure: { attemptID, sessionID: "worker-session", feedback: long },
    acceptedResult: {
      attemptID,
      artifact: long,
      result: { summary: long, evidence },
      routeState: "passed",
      packet: null,
    },
    checkEvidence: evidence.map((value, index) => ({
      id: `check-${index}`,
      checkID: `check-id-${index}`,
      artifact: value,
      outcome: "passed",
      exitCode: 0,
    })),
    integrationReview: {
      reviewID,
      state: "accepted",
      report: {
        finalCommit: long,
        findings: evidence.map((summary, index) => ({
          id: `finding-${index}`,
          severity: "high",
          summary,
          disposition: "open",
          path: long,
        })),
        fixes: evidence.map((summary, index) => ({ commit: `commit-${index}`, summary })),
        checks: evidence.map((evidence, index) => ({
          id: `review-check-${index}`,
          exitCode: 0,
          evidence,
        })),
        concerns: evidence,
      },
      completion: {
        routeState: "passed",
        failureCount: 1,
        failureLimit: 5,
        score: 1,
        feedback: long,
        packet: null,
      },
      concerns: evidence,
      problems: evidence,
    },
    nextDuty: { role: "runtime", action: "delivered", brief: long },
  })

  const rendered = renderTaskHandoff(handoff)
  expect(handoff.acceptedResult?.result?.summary).toBe(long)
  expect(handoff.acceptedResult?.result?.evidence).toHaveLength(40)
  expect(handoff.integrationReview?.report?.findings).toHaveLength(40)
  expect(rendered).toContain(long)
  expect(rendered).toContain("Accepted evidence: " + evidence[39])
  expect(rendered).toContain("finding-39")
  expect(rendered).toContain("Review issue: " + evidence[39])
})
