import { expect, test } from "bun:test"
import { selectSchedulingCandidates, unsentAttemptYields } from "./scheduling-selection.ts"

test("waiting repair order uses priority, then deterministic age and identity ties", () => {
  const a = { attemptID: "a", startedAt: 10, priority: 2 }
  const b = { attemptID: "b", startedAt: 10, priority: 2 }
  expect(unsentAttemptYields(b, a)).toBe(true)
  expect(unsentAttemptYields(a, b)).toBe(false)
  expect(unsentAttemptYields({ ...a, startedAt: 11 }, b)).toBe(true)
  expect(unsentAttemptYields({ ...a, priority: 0, startedAt: 1 }, b)).toBe(true)
  expect(unsentAttemptYields({ ...a, priority: 1, startedAt: 99 }, b)).toBe(false)
})

test("shared scheduling preserves candidate order and excludes work while the checkout is reserved", () => {
  const candidates = [
    { taskID: "first", scopes: ["src/**"] },
    { taskID: "second", scopes: ["docs/**"] },
  ]
  expect(selectSchedulingCandidates("shared", candidates, [])).toMatchObject({
    selectedTaskIDs: ["first"],
    holds: new Map([
      [
        "second",
        { reason: "Shared checkouts dispatch one task at a time.", reservationTaskIDs: ["first"] },
      ],
    ]),
  })
  expect(
    selectSchedulingCandidates("shared", candidates, [
      { shared: false, scopes: ["docs/**"], taskID: "active" },
    ]).selectedTaskIDs,
  ).toEqual([])
})

test("isolated scheduling keeps disjoint scopes and holds conflicting or shared reservations", () => {
  const candidates = [
    { taskID: "source", scopes: ["src/**"] },
    { taskID: "docs", scopes: ["docs/**"] },
    { taskID: "source-child", scopes: ["src/feature.ts"] },
    { taskID: "tests", scopes: ["test/**"] },
  ]
  const result = selectSchedulingCandidates("isolated", candidates, [
    { shared: false, scopes: ["docs/README.md"], taskID: "docs-active" },
  ])
  expect(result.selectedTaskIDs).toEqual(["source", "tests"])
  expect(result.holds.get("docs")).toMatchObject({ reservationTaskIDs: ["docs-active"] })
  expect(result.holds.get("source-child")).toMatchObject({ reservationTaskIDs: ["source"] })
  expect(
    selectSchedulingCandidates("isolated", candidates, [
      { shared: true, scopes: [], taskID: "shared-active" },
    ]).selectedTaskIDs,
  ).toEqual([])
})

test("physical plan homes partition same-path work without partitioning a shared home", () => {
  const candidates = [
    { taskID: "a-one", scopes: ["src/shared.ts"], workspaceKey: "/worktrees/a" },
    { taskID: "a-two", scopes: ["src/shared.ts"], workspaceKey: "/worktrees/a" },
    { taskID: "b-one", scopes: ["src/shared.ts"], workspaceKey: "/worktrees/b" },
  ]
  const shared = selectSchedulingCandidates("shared", candidates, [])
  expect(shared.selectedTaskIDs).toEqual(["a-one", "b-one"])
  expect(shared.holds.get("a-two")?.reservationTaskIDs).toEqual(["a-one"])

  const isolated = selectSchedulingCandidates("isolated", candidates, [
    {
      shared: true,
      scopes: [],
      taskID: "a-active",
      workspaceKey: "/worktrees/a",
    },
  ])
  expect(isolated.selectedTaskIDs).toEqual(["b-one"])
  expect(isolated.holds.get("a-one")?.reservationTaskIDs).toEqual(["a-active"])
})

test("isolated plan homes conflict by path and scope only within the same home", () => {
  const candidates = [
    { taskID: "a-conflict", scopes: ["src/shared.ts"], workspaceKey: "/worktrees/a" },
    { taskID: "a-disjoint", scopes: ["docs/guide.md"], workspaceKey: "/worktrees/a" },
    { taskID: "b-same-path", scopes: ["src/shared.ts"], workspaceKey: "/worktrees/b" },
  ]
  const result = selectSchedulingCandidates("isolated", candidates, [
    {
      shared: false,
      scopes: ["src/shared.ts"],
      taskID: "a-active",
      workspaceKey: "/worktrees/a",
    },
  ])
  expect(result.selectedTaskIDs).toEqual(["a-disjoint", "b-same-path"])
  expect(result.holds.get("a-conflict")?.reservationTaskIDs).toEqual(["a-active"])
})

test("one scheduling pass reserves each enrolled PR while preserving legacy scope holds", () => {
  const candidate = (
    taskID: string,
    workspaceKey: string,
    scopes: string[],
    prTargetID?: string,
  ) => ({ taskID, workspaceKey, scopes, prTargetID })
  const selection = selectSchedulingCandidates(
    "isolated",
    [
      candidate("first", "/home", ["shared.ts"], "pr-one"),
      candidate("same-target", "/other-home", ["disjoint.ts"], "pr-one"),
      candidate("other-target", "/home", ["shared.ts"], "pr-two"),
      candidate("legacy", "/home", ["shared.ts"]),
    ],
    [],
  )
  expect(selection.selectedTaskIDs).toEqual(["first", "other-target"])
  expect(selection.holds.get("same-target")?.reservationTaskIDs).toEqual(["first"])
  expect(selection.holds.get("legacy")?.reservationTaskIDs).toEqual(["first", "other-target"])
})

test("a shared trunk writer and an isolated PR can progress in either admission order", () => {
  const trunk = { taskID: "trunk", workspaceKey: "/repo", scopes: ["shared.ts"] }
  const pr = { ...trunk, taskID: "pr", prTargetID: "pr-one" }
  expect(
    selectSchedulingCandidates("isolated", [pr], [{ ...trunk, shared: true }]).selectedTaskIDs,
  ).toEqual(["pr"])
  expect(
    selectSchedulingCandidates("shared", [trunk], [{ ...pr, shared: false }]).selectedTaskIDs,
  ).toEqual(["trunk"])
  expect(
    selectSchedulingCandidates("shared", [trunk], [{ ...pr, shared: true }]).selectedTaskIDs,
  ).toEqual([])
})
