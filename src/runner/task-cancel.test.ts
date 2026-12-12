import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  drive,
  fixture,
  runPlan,
  takeoverFixture,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { landingCancelledIn } from "./pr-delivery/landing-binding.ts"
import type { AttemptRow } from "./store.ts"

useRuntimeFixtureCleanup()

type Fixture = ReturnType<typeof fixture>

async function twoActiveSiblings(options: { autoResume?: boolean } = {}) {
  const f = fixture({
    ...options,
    delayed: true,
    independent: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await f.runtime.tick()
  const byTask = (index: number) =>
    f.store.attempts(planID).find((attempt) => attempt.task_id === f.tasks[index]!.id)!
  const [target, sibling] = [byTask(0), byTask(1)]
  expect([target.state, sibling.state]).toEqual(["running", "running"])
  expect(f.sessions.get(target.session_id)!.busy).toBe(true)
  expect(f.sessions.get(sibling.session_id)!.busy).toBe(true)
  return { f, planID, target, sibling }
}

const attempt = (f: Fixture, planID: string, id: string) =>
  f.store.attempts(planID).find((candidate) => candidate.id === id)!
const node = (f: Fixture, planID: string, taskID: string) =>
  f.store.nodes(planID).find((candidate) => candidate.task_id === taskID)!
const touched = (f: Fixture, sessionID: string) =>
  f.events.filter((event) => event.endsWith(sessionID) || event.includes(`${sessionID}:`))

function cancelTask(f: Fixture, planID: string, target: AttemptRow, requestID = "cancel-one") {
  return f.runtime.command(
    {
      requestID,
      planID,
      action: "cancel",
      taskID: target.task_id,
      attemptID: target.id,
      reason: "The user withdrew this task only.",
    },
    "owner",
  )
}

test("a task-scoped cancel stops and settles only its own worker; the sibling and plan keep running", async () => {
  const { f, planID, target, sibling } = await twoActiveSiblings()
  writeFileSync(join(target.workspace, "useful.txt"), "keep me")
  const sibling0 = { ...attempt(f, planID, sibling.id) }
  const siblingEvents = touched(f, sibling.session_id).length
  const admissions = () =>
    f.store.repository.read((db) =>
      db
        .query<{ attempt_id: string; state: string }, []>(
          "SELECT attempt_id,state FROM delegated_agent_admissions WHERE kind='runner'",
        )
        .all(),
    )

  const receipt = await cancelTask(f, planID, target)
  expect(receipt).toMatchObject({
    status: "cancelling",
    scope: "task",
    taskID: target.task_id,
    attemptID: target.id,
  })
  // The exact request replays its receipt; it records the intent once.
  expect(await cancelTask(f, planID, target)).toEqual(receipt)
  expect(f.store.activityCount(planID, target.task_id, { events: ["TASK_CANCEL_REQUESTED"] })).toBe(
    1,
  )
  expect(f.store.plan(planID)?.state).toBe("running")

  await f.runtime.tick()
  // The interrupt reaches only the target; it is not resumed.
  expect(f.events).toContain(`stop:${target.session_id}`)
  await drive(f.runtime, 4)
  expect(attempt(f, planID, target.id).state).toBe("cancelled")
  expect(node(f, planID, target.task_id).state).toBe("cancelled")
  expect(f.store.activityCount(planID, target.task_id, { events: ["ATTEMPT_RESUMED"] })).toBe(0)
  expect(f.store.activityCount(planID, target.task_id, { events: ["TASK_CANCEL_SETTLED"] })).toBe(1)
  // The capacity slot is released when capacity is next settled.
  await f.runtime.delegatedAgentCapacity.settings()
  expect(admissions().find((row) => row.attempt_id === target.id)?.state).toBe("released")
  // The target's work stays in its preserved worktree.
  expect(existsSync(target.workspace)).toBe(true)
  expect(readFileSync(join(target.workspace, "useful.txt"), "utf8")).toBe("keep me")

  // The sibling was neither interrupted nor re-prompted, and kept its route and input.
  expect(touched(f, sibling.session_id)).toHaveLength(siblingEvents)
  expect(attempt(f, planID, sibling.id)).toMatchObject({
    state: "running",
    session_id: sibling0.session_id,
    message_id: sibling0.message_id,
    policy: sibling0.policy,
    workspace: sibling0.workspace,
  })
  expect(f.sessions.get(sibling.session_id)!.busy).toBe(true)
  expect(f.store.plan(planID)?.state).toBe("running")
  expect(f.store.dispatchPause(planID)).toBeUndefined()

  // The sibling then finishes normally.
  f.completeWorker(sibling.session_id)
  await drive(f.runtime, 12)
  expect(attempt(f, planID, sibling.id).state).toBe("accepted")
  expect(attempt(f, planID, target.id).state).toBe("cancelled")
  expect(f.store.attempts(planID)).toHaveLength(2)
})

test("a native interrupt that races a pending task cancel is settled, never auto-resumed", async () => {
  const { f, planID, target, sibling } = await twoActiveSiblings({ autoResume: true })
  await cancelTask(f, planID, target, "cancel-before-native-interrupt")
  // The worker stops on its own before the scheduler's interrupt.
  f.completeWorker(target.session_id, "interrupted")
  const prompts = f.events.filter((event) => event.startsWith("prompt:")).length
  await drive(f.runtime, 4)
  expect(attempt(f, planID, target.id).state).toBe("cancelled")
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(prompts)
  expect(
    f.store.activityCount(planID, target.task_id, {
      events: ["WORKER_AUTO_RESUME_ATTEMPTED", "ATTEMPT_RESUMED"],
    }),
  ).toBe(0)
  expect(attempt(f, planID, sibling.id).state).toBe("running")
  expect(f.store.plan(planID)?.state).toBe("running")
})

test("a worker the runtime already auto-resumed after a native interrupt is cancelled before its prompt", async () => {
  const { f, planID, target, sibling } = await twoActiveSiblings({ autoResume: true })
  // A native interrupt alone: the runtime resumes the same attempt with a reserved input.
  f.completeWorker(target.session_id, "interrupted")
  await f.runtime.tick()
  expect(f.store.activityCount(planID, target.task_id, { events: ["ATTEMPT_RESUMED"] })).toBe(1)
  const resumed = attempt(f, planID, target.id)
  expect(resumed.message_id).not.toBe(target.message_id)
  // As live: the resumed attempt is preparing, its reserved input not yet prompted.
  expect(resumed.state).toBe("preparing")
  expect(f.events).not.toContain(`prompt:${resumed.message_id}`)

  await cancelTask(f, planID, resumed, "cancel-after-auto-resume")
  await drive(f.runtime, 6)
  expect(attempt(f, planID, target.id).state).toBe("cancelled")
  expect(node(f, planID, target.task_id).state).toBe("cancelled")
  expect(f.events).not.toContain(`prompt:${resumed.message_id}`)
  expect(f.store.activityCount(planID, target.task_id, { events: ["ATTEMPT_RESUMED"] })).toBe(1)
  expect(attempt(f, planID, sibling.id).state).toBe("running")
  expect(f.store.plan(planID)?.state).toBe("running")
})

test("a held interrupted task: resume is refused while its cancel settles, then the hold ends", async () => {
  const { f, planID, target, sibling } = await twoActiveSiblings()
  f.completeWorker(target.session_id, "interrupted")
  await f.runtime.tick()
  expect(f.store.plan(planID)?.state).toBe("blocked")
  await cancelTask(f, planID, target, "cancel-held-interrupt")
  await expect(
    f.runtime.command(
      {
        requestID: "resume-during-cancel",
        planID,
        action: "resume",
        taskID: target.task_id,
        attemptID: target.id,
        reason: "Try to keep going.",
      },
      "owner",
    ),
  ).rejects.toThrow("task-scoped cancel")
  await drive(f.runtime, 4)
  expect(attempt(f, planID, target.id).state).toBe("cancelled")
  expect(f.store.activityCount(planID, target.task_id, { events: ["ATTEMPT_RESUMED"] })).toBe(0)
  // The hold this attempt caused ends with it; the sibling continues and finishes.
  expect(f.store.plan(planID)?.state).toBe("running")
  expect(attempt(f, planID, sibling.id).state).toBe("running")
  f.completeWorker(sibling.session_id)
  await drive(f.runtime, 12)
  expect(attempt(f, planID, sibling.id).state).toBe("accepted")
})

test("a quiet taken-over task is cancelled without takeover-submit and without touching the Architect", async () => {
  const { f, worker } = await takeoverFixture()
  const planID = f.receipt.planID
  writeFileSync(join(worker.workspace, "notes.txt"), "half done")
  const result = await f.runtime.takeover(
    { attemptID: worker.id, reason: "Withdrawn", requestID: "take-to-withdraw" },
    "owner",
  )
  expect(result.status).toBe("taken-over")
  const takeover = attempt(f, planID, result.attemptID!)
  expect(takeover.state).toBe("running")
  const ownerEvents = touched(f, "owner").length

  expect(await cancelTask(f, planID, takeover, "cancel-taken-over")).toMatchObject({
    status: "cancelling",
    attemptID: takeover.id,
  })
  await drive(f.runtime, 4)
  expect(attempt(f, planID, takeover.id).state).toBe("cancelled")
  expect(node(f, planID, takeover.task_id).state).toBe("cancelled")
  expect(touched(f, "owner")).toHaveLength(ownerEvents)
  expect(readFileSync(join(worker.workspace, "notes.txt"), "utf8")).toBe("half done")
})

test("a queued task is cancelled at once; a task-scoped cancel of a draft plan is refused", async () => {
  const f = fixture({
    delayed: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
  })
  const planID = f.receipt.planID
  await expect(
    f.runtime.command(
      { requestID: "cancel-draft-task", planID, action: "cancel", taskID: f.tasks[1]!.id },
      "owner",
    ),
  ).rejects.toThrow("task-scoped cancel needs a running or blocked plan")
  await runPlan(f)
  await f.runtime.tick()
  // b depends on a here, so it is still queued.
  expect(node(f, planID, f.tasks[1]!.id).state).toBe("queued")
  expect(
    await f.runtime.command(
      { requestID: "cancel-queued-task", planID, action: "cancel", taskID: f.tasks[1]!.id },
      "owner",
    ),
  ).toMatchObject({ status: "cancelling", attemptID: null })
  expect(node(f, planID, f.tasks[1]!.id).state).toBe("cancelled")
  expect(f.store.plan(planID)?.state).toBe("running")
  expect(f.store.attempts(planID)[0]?.state).toBe("running")
})

test("a pending task cancel revokes only that landing before the worker stops", async () => {
  const { f, planID, target, sibling } = await twoActiveSiblings()
  const targets = new CodeReviewIntegrationTargetStore(f.repository)
  const landingFor = (worker: AttemptRow) =>
    f.store.atomic(
      (db) =>
        targets.createOrExtendIn(db, {
          projectID: "project",
          taskIDs: [worker.task_id],
          branch: `feature/${worker.task_id}`,
          baseBranch: "main",
          baseRevision: f.base,
          expectedHead: f.base,
          currentHead: f.base,
        }).target.id,
    )
  const targetID = landingFor(target),
    siblingID = landingFor(sibling)
  const stopped = (id: string, worker: AttemptRow) =>
    f.store.read((db) => landingCancelledIn(db, f.root, id, worker.task_id))
  expect(stopped(targetID, target)).toBe(false)
  await cancelTask(f, planID, target)
  expect(stopped(targetID, target)).toBe(true)
  expect(stopped(siblingID, sibling)).toBe(false)
})
