import { describe, expect, test } from "bun:test"
import { resolveRequest, selectedResolveRequest } from "./request.ts"
import type { Revision } from "./request.ts"

const task = "00000000-0000-4000-8000-000000000001"
const plan = "00000000-0000-4000-8000-0000000000aa"
const revision = (n: number, artifact: boolean): Revision => ({
  planID: plan,
  attemptID: `00000000-0000-4000-8000-00000000000${n}`,
  attemptNumber: n,
  state: "succeeded",
  baseRevision: "a".repeat(40),
  artifactRevision: artifact ? String(n).repeat(40) : null,
  startedAt: n,
})
// History is chronological; newest attempt 3 has no artifact.
const history = [revision(1, true), revision(2, true), revision(3, false)]

describe("resolveRequest", () => {
  test("task and live need no history", () => {
    expect(resolveRequest(task, { mode: "task" }, undefined, [])).toEqual({
      taskID: task,
      mode: "task",
    })
    expect(resolveRequest(task, { mode: "live" }, undefined, [])).toEqual({
      taskID: task,
      mode: "live",
    })
  })
  test("plan takes the chosen plan, else the task's", () => {
    expect(resolveRequest(task, { mode: "plan" }, { planID: plan }, [])).toEqual({
      taskID: task,
      mode: "plan",
      planID: plan,
    })
    expect(resolveRequest(task, { mode: "plan" }, { planID: null }, [])).toBeUndefined()
  })
  test("attempt defaults to the server's newest retained artifact, not the newest attempt", () => {
    expect(resolveRequest(task, { mode: "attempt" }, undefined, history)?.attemptID).toBe(
      history[1]!.attemptID,
    )
    expect(
      resolveRequest(task, { mode: "attempt" }, undefined, [history[0]!], history[1]!.attemptID)
        ?.attemptID,
    ).toBe(history[1]!.attemptID)
    expect(
      resolveRequest(task, { mode: "attempt" }, undefined, [revision(1, false)]),
    ).toBeUndefined()
    expect(resolveRequest(task, { mode: "attempt" }, undefined, history, null)).toBeUndefined()
    const laterArtifact = revision(4, true)
    expect(
      resolveRequest(task, { mode: "attempt" }, undefined, history, laterArtifact.attemptID),
    ).toMatchObject({ attemptID: laterArtifact.attemptID })
  })
  test("since preserves explicit baseline and head selections", () => {
    expect(
      resolveRequest(
        task,
        {
          mode: "since",
          baseAttemptID: history[0]!.attemptID,
          headAttemptID: history[1]!.attemptID,
        },
        undefined,
        history,
      ),
    ).toEqual({
      taskID: task,
      mode: "since",
      baseAttemptID: history[0]!.attemptID,
      headAttemptID: history[1]!.attemptID,
    })
    expect(
      resolveRequest(
        task,
        { mode: "since", baseComparisonID: "a".repeat(64), headAttemptID: history[1]!.attemptID },
        undefined,
        [],
      ),
    ).toEqual({
      taskID: task,
      mode: "since",
      baseComparisonID: "a".repeat(64),
      headAttemptID: history[1]!.attemptID,
    })
    expect(resolveRequest(task, { mode: "since" }, undefined, history, null)).toBeUndefined()
    expect(
      resolveRequest(
        task,
        {
          mode: "since",
          baseComparisonID: "a".repeat(64),
          headComparisonID: "b".repeat(64),
        },
        undefined,
        [],
      ),
    ).toEqual({
      taskID: task,
      mode: "since",
      baseComparisonID: "a".repeat(64),
      headComparisonID: "b".repeat(64),
    })
  })
})

describe("selectedResolveRequest", () => {
  test("waits for the newest retained selection, then reports a missing comparison", () => {
    const request = { mode: "attempt" as const }
    expect(
      selectedResolveRequest({
        taskID: "task",
        request,
        task: undefined,
        revisions: [],
        latestComparisonLoading: true,
      }),
    ).toBeUndefined()
    expect(
      selectedResolveRequest({
        taskID: "task",
        request,
        task: undefined,
        revisions: [],
        latestRetainedAttemptID: null,
        latestComparisonLoading: false,
      }),
    ).toBeNull()
  })

  test("resolves an exact retained comparison independently of the current mode history", () => {
    expect(
      selectedResolveRequest({
        taskID: task,
        request: { mode: "task", comparisonID: "a".repeat(64) },
        task: undefined,
        revisions: [],
        latestComparisonLoading: true,
      }),
    ).toEqual({ taskID: task, mode: "task", comparisonID: "a".repeat(64) })
  })
})
