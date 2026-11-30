import { expect, test } from "bun:test"
import type { AttemptRow } from "./store.ts"
import {
  fixture,
  runPlan,
  drive,
  useRuntimeFixtureCleanup,
  type fixture as Fixture,
} from "./runtime.fixture.ts"
import { planWorkNodes } from "./task-cancel.ts"

useRuntimeFixtureCleanup()

type F = ReturnType<typeof Fixture>

const edges = (f: F, planID: string) => ({
  body: (
    JSON.parse(f.store.plan(planID)!.body).dependencies as {
      prerequisite: string
      successor: string
    }[]
  ).map(({ prerequisite, successor }) => `${prerequisite}>${successor}`),
  rows: f.store
    .read((db) =>
      db
        .query<{ prerequisite: string; successor: string }, [string]>(
          "SELECT prerequisite,successor FROM runner_dependencies WHERE plan_id=?",
        )
        .all(planID),
    )
    .map(({ prerequisite, successor }) => `${prerequisite}>${successor}`),
})

/** A accepted, B waiting on A's integration, then A's retained repair loses its fence. */
async function releasedPrerequisite() {
  const f = fixture({
    commit: true,
    taskFiles: [
      { name: "a", path: "a.txt", scope: ["a.txt", "repair-notes.txt"] },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID
  const [a, b] = f.tasks as [(typeof f.tasks)[0], (typeof f.tasks)[0]]
  await runPlan(f)
  await drive(f.runtime, 10)
  const original = f.store.attempts(planID).find((attempt) => attempt.task_id === a.id)!
  expect(f.store.nodes(planID).map((node) => node.state)).toEqual(["accepted", "queued"])
  expect(f.store.attempts(planID).some((attempt) => attempt.task_id === b.id)).toBe(false)
  Object.assign(f.sessions.get(original.session_id)!, {
    busy: false,
    pendingInput: false,
    pendingPermissions: 0,
    pendingForms: 0,
    observationUnstable: false,
  })
  const artifact = f.store.nodes(planID)[0]!.artifact!
  await f.runtime.command(
    {
      requestID: "repair-prerequisite",
      planID,
      action: "retained-repair",
      taskID: a.id,
      attemptID: original.id,
      artifact,
      reason: "The accepted prerequisite misses an edge case.",
    },
    "owner",
  )
  const records = Reflect.get(f.runtime, "repairRecords") as {
    retainedRepairForAttempt: (candidate: AttemptRow) => unknown
  }
  const lookup = records.retainedRepairForAttempt
  records.retainedRepairForAttempt = () => undefined
  try {
    await f.runtime.tick()
    await f.runtime.tick()
  } finally {
    records.retainedRepairForAttempt = lookup
  }
  return { f, planID, a, b, original }
}

test("a runtime-released prerequisite keeps its edges, holds its successor and recovers its exact attempt", async () => {
  const { f, planID, a, b, original } = await releasedPrerequisite()
  // The reservation was released by the runtime: no cancellation was requested.
  expect(f.store.nodes(planID).map((node) => node.state)).toEqual(["cancelled", "queued"])
  expect(f.store.attempts(planID).find((x) => x.id === original.id)?.state).toBe("cancelled")
  expect(f.store.hasActivity(planID, a.id, { events: ["TASK_CANCEL_REQUESTED"] })).toBe(false)
  await drive(f.runtime, 4)
  expect(edges(f, planID)).toEqual({ body: [`${a.id}>${b.id}`], rows: [`${a.id}>${b.id}`] })
  expect(f.store.latestTransition(planID, null, "DEPENDENCY_EDGE_DROPPED")).toBeUndefined()
  expect(f.store.plan(planID)).toMatchObject({
    state: "blocked",
    reason: "Retained repair is missing a valid owner/control authorization fence",
  })
  expect(f.store.attempts(planID).some((attempt) => attempt.task_id === b.id)).toBe(false)
  expect(f.store.execution(b.id)?.waitingOn).toEqual([a.id])
  expect(JSON.parse(f.store.plan(planID)!.body).integrationOrder).toEqual([a.id, b.id])

  await f.runtime.command(
    {
      requestID: "recover-released-prerequisite",
      planID,
      action: "resume",
      taskID: a.id,
      attemptID: original.id,
      reason: "Recover the exact released retained repair.",
    },
    "owner",
  )
  expect(f.store.plan(planID)?.state).toBe("running")
  expect(f.store.attempts(planID).filter((x) => x.task_id === a.id)).toMatchObject([
    { id: original.id, state: "preparing", workspace: original.workspace },
  ])
  expect(f.store.nodes(planID).map((node) => node.state)).toEqual(["running", "queued"])
  await drive(f.runtime, 2)
  expect(edges(f, planID)).toEqual({ body: [`${a.id}>${b.id}`], rows: [`${a.id}>${b.id}`] })
  expect(f.store.attempts(planID).some((attempt) => attempt.task_id === b.id)).toBe(false)
})

test("cancellation intent belongs to the epoch since the task last left a settled state", () => {
  const f = fixture({ taskFiles: [{ name: "a", path: "a.txt" }] })
  const planID = f.receipt.planID
  const taskID = f.tasks[0]!.id
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'running') WHERE id=?",
      )
      .run(planID),
  )
  const state = () => planWorkNodes(f.store, planID)[0]!.state
  const cancelRequest = () =>
    f.store.record(planID, taskID, "TASK_CANCEL_REQUESTED", { caller: "owner", attemptID: null })

  f.store.move(planID, taskID, "READY")
  f.store.move(planID, taskID, "CANCEL")
  expect(state()).toBe("blocked") // released by the runtime
  f.store.move(planID, taskID, "RETRY")
  cancelRequest()
  f.store.move(planID, taskID, "CANCEL")
  expect(state()).toBe("cancelled") // requested in this epoch
  f.store.move(planID, taskID, "RETRY")
  f.store.move(planID, taskID, "CANCEL")
  expect(state()).toBe("blocked") // the earlier request ended with its epoch
  f.store.record(planID, null, "CANCEL_REQUESTED", { caller: "owner" })
  expect(state()).toBe("cancelled") // a whole-plan cancellation drops it
  f.store.move(planID, taskID, "RESUME")
  f.store.move(planID, taskID, "CANCEL")
  expect(state()).toBe("blocked") // recovered after the plan cancellation, released again
})
