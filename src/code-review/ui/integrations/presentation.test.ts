import { expect, test } from "bun:test"
import { integrationLabel, integrationOptions } from "./label.ts"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"

test("actual integration labels keep target, source attempt, artifact, PR, and batch distinct", () => {
  const integration = {
    id: "22222222-2222-4222-8222-222222222222",
    target: {
      id: "33333333-3333-4333-8333-333333333333",
      projectID: "project",
      taskIDs: ["11111111-1111-4111-8111-111111111111", "66666666-6666-4666-8666-666666666666"],
      branch: "feature/shared",
      baseBranch: "main",
      baseRevision: "a".repeat(40),
      pullRequest: { id: "pr", number: 42, url: "https://example.test/pr/42", title: "Review" },
      createdAt: 1,
      updatedAt: 2,
    },
    taskID: "11111111-1111-4111-8111-111111111111",
    planID: null,
    attemptID: "44444444-4444-4444-8444-444444444444",
    sourceBaseRevision: "b".repeat(40),
    sourceArtifactRevision: "c".repeat(40),
    sourceWorkspaceID: "worker-worktree",
    targetBeforeRevision: "d".repeat(40),
    targetAfterRevision: "e".repeat(40),
    landedCommits: ["e".repeat(40)],
    proofID: "proof",
    lineage: "proven",
    batch: {
      batchID: "55555555-5555-4555-8555-555555555555",
      taskIDs: ["11111111-1111-4111-8111-111111111111", "66666666-6666-4666-8666-666666666666"],
    },
    createdAt: 3,
  } satisfies CodeReviewIntegration

  expect(integrationLabel(integration)).toContain("ddddddd→eeeeeee")
  const long = { ...integration, target: { ...integration.target, branch: "x".repeat(512) } }
  expect(Array.from(integrationLabel(long)).length).toBeLessThanOrEqual(64)
  const other = { ...long, id: "22222222-2222-4222-8222-222222222223" }
  expect(integrationLabel(other)).not.toBe(integrationLabel(long))
  const options = integrationOptions([other], integration.id)
  expect(options[0]?.label).not.toBe(options[2]?.label)
  expect(options[0]?.value).toBe(integration.id)
  expect(options.every((option) => Array.from(option.label).length <= 64)).toBe(true)
})
