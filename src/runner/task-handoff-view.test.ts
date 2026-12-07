import { expect, test } from "bun:test"
import { TaskHandoffSchema } from "../tasks/handoff-contract.ts"
import { renderTaskHandoff } from "./task-handoff-view.ts"

const taskID = "00000000-0000-4000-8000-000000000001"
const attemptID = "00000000-0000-4000-8000-000000000002"
const reviewID = "00000000-0000-4000-8000-000000000003"

test("task handoffs preserve complete authored results and review reports", () => {
  const long = "x".repeat(8_000)
  const evidence = Array.from({ length: 40 }, (_, index) => `evidence-${index}-${long}`)
  const workerPacket = {
    worked: "worker result",
    wentWrong: long,
    struggled: "worker friction",
    recommendations: "worker recommendation",
  }
  const auditorPacket = {
    worked: "auditor result",
    wentWrong: long,
    struggled: "auditor friction",
    recommendations: "review recommendation",
  }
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
      result: { summary: long, evidence, commitMessage: "fix: carry the full result" },
      routeState: "passed",
      packet: workerPacket,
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
        finalCommit: "a".repeat(40),
        coverage: {
          selected: ["check"],
          omitted: [{ id: "other", reason: "Covered by check" }],
          uncertain: [],
        },
        findings: evidence.map((summary, index) => ({
          id: `finding-${index}`,
          severity: "high",
          summary,
          disposition: index % 2 ? "fixed" : "withdrawn",
          path: long,
        })),
        fixes: evidence.map((summary, index) => ({
          commit: index.toString(16).padStart(40, "0"),
          summary,
          findingIDs: [`finding-${index}`],
          paths: [`src/${index}.ts`],
        })),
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
        packet: auditorPacket,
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
  expect(rendered).toContain(JSON.stringify(handoff.acceptedResult!.result))
  expect(rendered).toContain("fix: carry the full result")
  expect(rendered).toContain(JSON.stringify(handoff.integrationReview!.report))
  expect(rendered).toContain('"reason":"Covered by check"')
  expect(rendered).toContain('"paths":["src/39.ts"]')
  expect(rendered).toContain(JSON.stringify(workerPacket))
  expect(rendered).toContain(JSON.stringify(auditorPacket))
  expect(rendered).toContain("Review issue: " + evidence[39])
})
