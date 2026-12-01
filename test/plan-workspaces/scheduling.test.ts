import { expect, test } from "bun:test"
import { effectiveStatus, type StatusFacts } from "../../src/tasks/schedule/status.ts"
import { planWorkspaceKey } from "../../src/runner/plan-workspace/binding.ts"
import { selectSchedulingCandidates } from "../../src/runner/scheduling-selection.ts"

test("worktree paths produce stable resource keys while trunk plans retain the project key", () => {
  expect(
    planWorkspaceKey(
      {
        directory: "/repo.worktrees/feature-a",
        branch: "feature/a",
        sourceHead: "a".repeat(40),
        sourceMode: "home-head",
        creatorSessionID: "creator",
      },
      "/repo",
    ),
  ).toBe("/repo.worktrees/feature-a")
  expect(planWorkspaceKey(undefined, "/repo")).toBe("/repo")
})

test("runtime selection and Tasks blockers isolate unrelated plan homes", () => {
  const candidates = [
    { taskID: "a", scopes: ["src/shared.ts"], workspaceKey: "/repo/feature-a" },
    { taskID: "b", scopes: ["src/shared.ts"], workspaceKey: "/repo/feature-b" },
  ]
  const selection = selectSchedulingCandidates("isolated", candidates, [
    {
      taskID: "active-a",
      shared: false,
      scopes: ["src/shared.ts"],
      workspaceKey: "/repo/feature-a",
    },
  ])
  expect(selection.selectedTaskIDs).toEqual(["b"])
  expect(selection.holds.get("a")?.reservationTaskIDs).toEqual(["active-a"])

  const facts: StatusFacts = {
    node: { state: "ready", reason: null },
    plan: { state: "running", reason: null, workspaceKey: "/repo/feature-a" },
    adoption: null,
    waitingOn: [],
    waits: [],
    pause: undefined,
    planMode: "isolated" as const,
    workspaceKey: "/repo/feature-a",
    scope: ["src/shared.ts"],
    ownAttempt: { attemptID: "a-retained", startedAt: 0 },
    reservations: [
      {
        taskID: "active-a",
        attemptID: "a-retained",
        shared: false,
        scopes: ["src/shared.ts"],
        workspaceKey: "/repo/feature-a",
      },
    ],
    reference: (taskID: string) => taskID,
  }
  expect(effectiveStatus(facts)).toMatchObject({ status: "ready", blockers: [] })
  expect(
    effectiveStatus({
      ...facts,
      workspaceKey: "/repo/feature-a",
      plan: { ...facts.plan, workspaceKey: "/repo/feature-a" },
      reservations: [
        ...facts.reservations,
        {
          taskID: "other-a",
          attemptID: "other-attempt",
          shared: false,
          scopes: ["src/shared.ts"],
          workspaceKey: "/repo/feature-a",
        },
      ],
    }),
  ).toMatchObject({ status: "blocked", blockers: ["other-a"] })
})
