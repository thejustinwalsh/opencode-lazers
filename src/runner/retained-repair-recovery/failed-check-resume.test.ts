import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "../artifacts.ts"
import { drive, reopenRuntime, useRuntimeFixtureCleanup } from "../runtime.fixture.ts"
import { retainedRepairVerificationFailure } from "./verification-failure-fixture.ts"

useRuntimeFixtureCleanup()

type State = Awaited<ReturnType<typeof retainedRepairVerificationFailure>>

const resume = (state: State, requestID: string, caller = "owner", runtime = state.f.runtime) =>
  runtime.command(
    {
      requestID,
      planID: state.planID,
      action: "resume",
      taskID: state.task.id,
      attemptID: state.original.id,
      reason: "Finish the remaining retained work.",
    },
    caller,
  )

const prompts = (state: State) => state.f.events.filter((event) => event.startsWith("prompt:"))
const sessions = (state: State) => state.f.events.filter((event) => event.startsWith("create:"))
const idle = {
  busy: false,
  pendingInput: false,
  pendingPermissions: 0,
  pendingForms: 0,
  observationUnstable: false,
}

async function expectSameWorkerAccepted(
  state: State,
  before: { prompts: number; sessions: number },
  runtime = state.f.runtime,
  store = state.f.store,
) {
  await drive(runtime, 12)
  expect(store.plan(state.planID)?.state).toBe("accepted")
  expect(store.attempts(state.planID)).toHaveLength(1)
  expect(store.attempts(state.planID)[0]).toMatchObject({
    id: state.original.id,
    session_id: state.original.session_id,
    workspace: state.original.workspace,
    policy: state.original.policy,
    state: "accepted",
  })
  expect(prompts(state).length).toBeGreaterThan(before.prompts)
  expect(sessions(state)).toHaveLength(before.sessions)
}

const counts = (state: State) => ({
  prompts: prompts(state).length,
  sessions: sessions(state).length,
})

test("a retained repair whose completed turn failed its check resumes the same worker after restart", async () => {
  const state = await retainedRepairVerificationFailure()
  state.breakCheck(false)
  const before = counts(state)
  await state.f.runtime.stop()
  const reopened = reopenRuntime(state.f)
  expect(await resume(state, "resume-check-failure", "owner", reopened.runtime)).toMatchObject({
    status: "resuming",
  })
  expect(
    reopened.store.latestTransition<Record<string, unknown>>(
      state.planID,
      state.task.id,
      "ATTEMPT_RESUMED",
    ),
  ).toMatchObject({
    previousMessageID: state.repair.messageID,
    terminalInputID: state.repair.messageID,
    terminalOutcome: "succeeded",
    retainedRepairContinuation: { operationID: state.repair.operationID },
  })
  await expectSameWorkerAccepted(state, before, reopened.runtime, reopened.store)
})

test("a retained repair can fail its check again and resume again", async () => {
  const state = await retainedRepairVerificationFailure()
  const before = counts(state)
  expect(await resume(state, "resume-still-failing")).toMatchObject({ status: "resuming" })
  await drive(state.f.runtime, 12)
  expect(state.f.store.attempts(state.planID)[0]?.state).toBe("failed")
  expect(state.f.store.plan(state.planID)?.state).toBe("blocked")
  Object.assign(state.worker, idle)
  state.breakCheck(false)
  expect(await resume(state, "resume-again")).toMatchObject({ status: "resuming" })
  await expectSameWorkerAccepted(state, before)
})

test("a reconciled re-hold keeps the failed-check resume", async () => {
  const state = await retainedRepairVerificationFailure()
  await state.f.runtime.command(
    { requestID: "reconcile-check-failure", planID: state.planID, action: "reconcile" },
    "owner",
  )
  await drive(state.f.runtime, 6)
  expect(state.f.store.plan(state.planID)?.state).toBe("blocked")
  state.breakCheck(false)
  const before = counts(state)
  expect(await resume(state, "resume-reconciled")).toMatchObject({ status: "resuming" })
  await expectSameWorkerAccepted(state, before)
})

test("cancellation alone prompts nothing; the owner's explicit resume continues the worker", async () => {
  const state = await retainedRepairVerificationFailure()
  const before = counts(state)
  await state.f.runtime.command(
    { requestID: "cancel-check-failure", planID: state.planID, action: "cancel", reason: "Pause." },
    "owner",
  )
  await drive(state.f.runtime, 6)
  expect(state.f.store.plan(state.planID)?.state).toBe("cancelled")
  expect(state.f.store.latestTransition(state.planID, null, "CANCEL_REQUESTED")).toBeDefined()
  expect(counts(state)).toEqual(before)
  state.breakCheck(false)
  expect(await resume(state, "resume-cancelled")).toMatchObject({ status: "resuming" })
  await expectSameWorkerAccepted(state, before)
})

test("a moved clean HEAD is ordinary work that verification checks after the resume", async () => {
  const state = await retainedRepairVerificationFailure()
  writeFileSync(join(state.original.workspace, "repair-notes.txt"), "useful extra work\n")
  git(state.original.workspace, ["add", "repair-notes.txt"])
  git(state.original.workspace, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "useful extra work",
  ])
  state.breakCheck(false)
  const before = counts(state)
  expect(await resume(state, "resume-moved-head")).toMatchObject({ status: "resuming" })
  await expectSameWorkerAccepted(state, before)
})

test("a candidate capture failure also leaves a resumable failed attempt", async () => {
  const state = await retainedRepairVerificationFailure({ captureFailure: true })
  state.releaseCapture()
  const before = counts(state)
  expect(await resume(state, "resume-capture-failure")).toMatchObject({ status: "resuming" })
  await expectSameWorkerAccepted(state, before)
})

test.each([
  ["a foreign caller", (_state: State): string => "intruder"],
  [
    "a busy worker",
    (state: State): string => {
      Object.assign(state.worker, { busy: true })
      return "owner"
    },
  ],
  [
    "a pending form",
    (state: State): string => {
      Object.assign(state.worker, { pendingForms: 1 })
      return "owner"
    },
  ],
  [
    "a changed route",
    (state: State): string => {
      Object.assign(state.worker, { model: { providerID: "openai", id: "other-model" } })
      return "owner"
    },
  ],
  [
    "a changed native input",
    (state: State): string => {
      Object.assign(state.worker, { turn: { inputID: "msg_foreign", state: "completed" } })
      return "owner"
    },
  ],
] as const)(
  "a failed-check resume with %s is refused before any reservation",
  async (_l, change) => {
    const state = await retainedRepairVerificationFailure()
    const caller = change(state)
    const version = state.f.store.plan(state.planID)!.version
    await expect(resume(state, "resume-refused", caller)).rejects.toThrow()
    expect(state.f.store.plan(state.planID)).toMatchObject({ state: "blocked", version })
    expect(state.f.store.attempts(state.planID)[0]).toMatchObject({
      state: "failed",
      message_id: state.repair.messageID,
    })
  },
)
