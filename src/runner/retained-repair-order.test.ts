import { expect, test } from "bun:test"
import { drive, fixture, runPlan, useRuntimeFixtureCleanup } from "./runtime.fixture.ts"
import { TaskScheduleOwner } from "../tasks/schedule/owner.ts"

useRuntimeFixtureCleanup()

test("two queued overlapping retained repairs admit the earlier worker, then the later one", async () => {
  const f = fixture({
    independent: true,
    commit: true,
    taskFiles: [
      { name: "a", path: "a.txt", scope: ["a.txt", "shared.txt"] },
      { name: "b", path: "b.txt", scope: ["b.txt", "shared.txt"] },
    ],
    combinedCheckCommand: "true",
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await drive(f.runtime, 24)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  const accepted = f.store.attempts(planID)
  expect(accepted.map((attempt) => attempt.state)).toEqual(["accepted", "accepted"])
  const [first, second] = [...accepted].sort((left, right) => left.started_at - right.started_at)
  for (const attempt of accepted)
    Object.assign(f.sessions.get(attempt.session_id)!, {
      busy: false,
      pendingInput: false,
      pendingPermissions: 0,
      pendingForms: 0,
      observationUnstable: false,
    })
  const prompts = () => f.events.filter((event) => event.startsWith("prompt:"))
  const sessions = f.events.filter((event) => event.startsWith("create:")).length
  const before = prompts().length

  // The later-started attempt is queued first: request order does not decide admission.
  for (const attempt of [second!, first!])
    expect(
      await f.runtime.command(
        {
          requestID: `retained-repair-order-${attempt.id}`,
          planID,
          action: "retained-repair",
          taskID: attempt.task_id,
          attemptID: attempt.id,
          artifact: attempt.artifact!,
          reason: "Repair the retained work in its original worker.",
        },
        "owner",
      ),
    ).toMatchObject({ status: "retained-repair-requested", attemptID: attempt.id })
  const state = (id: string) => f.store.attempts(planID).find((attempt) => attempt.id === id)
  expect(state(first!.id)?.state).toBe("preparing")
  expect(state(second!.id)?.state).toBe("preparing")

  const owner = new TaskScheduleOwner(f.store.repository)
  const scheduled = async (taskID: string) => {
    await owner.settle()
    return f.store.repository.read((db) =>
      db
        .query<{ status: string; blocker_task_ids: string }, [string]>(
          "SELECT status,blocker_task_ids FROM task_schedule WHERE task_id=?",
        )
        .get(taskID),
    )
  }
  // Before admission the projection already names only the earlier repair as the blocker.
  expect(await scheduled(first!.task_id)).toEqual({ status: "ready", blocker_task_ids: "[]" })
  expect(await scheduled(second!.task_id)).toEqual({
    status: "blocked",
    blocker_task_ids: JSON.stringify([first!.task_id]),
  })

  await f.runtime.tick()
  expect(state(first!.id)).toMatchObject({
    state: "running",
    session_id: first!.session_id,
    workspace: first!.workspace,
  })
  expect(state(second!.id)?.state).toBe("preparing")
  expect(prompts()).toHaveLength(before + 1)
  expect(prompts().at(-1)).toBe(`prompt:${state(first!.id)!.message_id}`)
  expect(await scheduled(second!.task_id)).toMatchObject({
    blocker_task_ids: JSON.stringify([first!.task_id]),
  })

  await drive(f.runtime, 24)
  expect(f.store.attempts(planID)).toHaveLength(2)
  expect(state(first!.id)).toMatchObject({ state: "accepted", session_id: first!.session_id })
  expect(state(second!.id)).toMatchObject({
    state: "accepted",
    session_id: second!.session_id,
    workspace: second!.workspace,
  })
  // One repair prompt per retained worker; no new worker session.
  expect(prompts()).toHaveLength(before + 2)
  expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(sessions)
  owner.close()
})
