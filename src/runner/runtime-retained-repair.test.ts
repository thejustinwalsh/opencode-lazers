import { setProjectSetting } from "../projects/settings.ts"
import { expect, test } from "bun:test"
import { SessionMessage } from "@opencode/schema/session-message"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "./artifacts.ts"
import { RuntimeJournal } from "./runtime-journal.ts"
import { RetainedRepairRecords } from "./retained-repair-records.ts"
import {
  type LegacyFenceState,
  acceptedAttemptFixture,
  acceptedRetainedRepairFixture,
  deferred,
  drive,
  driveWithTaskSourceLandings,
  expectNoRecoveryAdmission,
  fixture,
  pauseRecoveryAtWorktrees,
  recoveryAdmissionSnapshot,
  recoveryCommand,
  reopenRuntime,
  reproduceLegacyRetainedRepairFenceFailure,
  runPlan,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { reproduceUnpromptedRetainedRepairFenceFailure } from "./retained-repair-recovery/fixture.ts"

useRuntimeFixtureCleanup()

test("retained repair of a dependent task reuses its admitted prompt lineage", async () => {
  const f = fixture({ commit: true })
  const planID = f.receipt.planID
  await runPlan(f)
  await driveWithTaskSourceLandings(f, 24)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  const original = f.store.attempts(planID).find((attempt) => attempt.task_id === f.tasks[1]!.id)!
  const worker = f.sessions.get(original.session_id)!
  Object.assign(worker, {
    busy: false,
    pendingInput: false,
    pendingPermissions: 0,
    pendingForms: 0,
    observationUnstable: false,
  })
  const prompts = f.events.filter((event) => event.startsWith("prompt:")).length
  const requested = await f.runtime.command(
    {
      requestID: "repair-dependent-retained-worker",
      planID,
      action: "retained-repair",
      taskID: original.task_id,
      attemptID: original.id,
      artifact: original.artifact!,
      reason: "Correct the dependent task using its retained implementation.",
    },
    "owner",
  )
  expect(requested).toMatchObject({ status: "retained-repair-requested" })
  await f.runtime.tick()
  expect(f.store.attempts(planID).find((attempt) => attempt.id === original.id)).toMatchObject({
    state: "running",
    session_id: original.session_id,
    workspace: original.workspace,
  })
  expect(f.store.attempts(planID)).toHaveLength(2)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(prompts + 1)
})

type UnpromptedFenceState = Awaited<
  ReturnType<typeof reproduceUnpromptedRetainedRepairFenceFailure>
>

test("retained repair carries an owned captured synthetic terminal input through same-worker dispatch", async () => {
  const { f, planID, task, original, artifact, worker } = await acceptedAttemptFixture({
    syntheticTerminalInput: true,
  })
  const nativeInputID = worker.turn!.inputID!
  expect(nativeInputID).not.toBe(original.message_id)
  expect(
    f.runtime.progress.matchesAssignedInput(
      original.id,
      original.session_id,
      original.message_id,
      nativeInputID,
    ),
  ).toBe(true)
  const originalSessionCount = f.events.filter((event) => event.startsWith("create:")).length
  const result = (await f.runtime.command(
    {
      requestID: "retained-repair-captured-terminal-input",
      planID,
      action: "retained-repair",
      taskID: task.id,
      attemptID: original.id,
      artifact,
      reason: "Continue from the captured successful native input.",
    },
    "owner",
  )) as { status: string; attemptID: string }
  expect(result).toMatchObject({ status: "retained-repair-requested", attemptID: original.id })
  const admitted = f.store.attempts(planID)[0]!
  const repair = f.store.latestRetainedRepair<{
    previousMessageID: string
    nativeInputID: string
    nativeAssignmentID: string
  }>(planID, task.id)!
  expect(repair).toMatchObject({
    previousMessageID: original.message_id,
    nativeInputID,
    nativeAssignmentID: original.message_id,
  })
  expect(admitted).toMatchObject({
    id: original.id,
    session_id: original.session_id,
    workspace: original.workspace,
    policy: original.policy,
    state: "preparing",
  })
  expect(admitted.message_id).not.toBe(original.message_id)

  await f.runtime.tick()

  const dispatched = f.store.attempts(planID)[0]!
  expect(dispatched).toMatchObject({
    id: original.id,
    session_id: original.session_id,
    workspace: original.workspace,
    policy: original.policy,
    state: "running",
  })
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(originalSessionCount)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(2)
  expect(worker.messages.some((message) => message.id === nativeInputID)).toBe(true)
})

test("an independent sibling verification hold does not invalidate a retained repair", async () => {
  const f = fixture({
    independent: true,
    commit: true,
    taskFiles: [
      { name: "a", path: "a.txt" },
      { name: "b", path: "b.txt" },
    ],
    checkCommand: (name, path) => (name === "b" ? "exit 7" : `test "$(cat ${path})" = "${name}"`),
    combinedCheckCommand: "true",
  })
  const planID = f.receipt.planID
  await runPlan(f)
  await f.runtime.tick()
  const initialAttempts = f.store.attempts(planID)
  expect(initialAttempts).toHaveLength(2)
  for (const attempt of initialAttempts) f.completeWorker(attempt.session_id)
  await drive(f.runtime, 12)

  // Both attempts may start in the same millisecond; select them by task, not by start order.
  const attemptFor = (taskID: string) =>
    f.store.attempts(planID).find((attempt) => attempt.task_id === taskID)
  const acceptedAttempt = attemptFor(f.tasks[0]!.id)
  const siblingAttempt = attemptFor(f.tasks[1]!.id)
  expect(acceptedAttempt).toBeDefined()
  expect(siblingAttempt).toBeDefined()
  expect(f.store.nodes(planID).map((node) => node.state)).toEqual(["accepted", "failed"])
  expect(f.store.plan(planID)?.state).toBe("blocked")
  for (const attempt of [acceptedAttempt!, siblingAttempt!]) {
    Object.assign(f.sessions.get(attempt.session_id)!, {
      busy: false,
      pendingInput: false,
      pendingPermissions: 0,
      pendingForms: 0,
      observationUnstable: false,
    })
  }
  const priorPrompts = f.events.filter((event) => event.startsWith("prompt:")).length
  const requested = (await f.runtime.command(
    {
      requestID: "retained-repair-with-sibling-verification-hold",
      planID,
      action: "retained-repair",
      taskID: acceptedAttempt!.task_id,
      attemptID: acceptedAttempt!.id,
      artifact: acceptedAttempt!.artifact!,
      reason: "Repair the accepted task without changing its captured ownership.",
    },
    "owner",
  )) as { status: string }
  expect(requested.status).toBe("retained-repair-requested")

  const repairRecords = Reflect.get(f.runtime, "repairRecords") as RetainedRepairRecords
  const journal = Reflect.get(f.runtime, "journal") as RuntimeJournal
  const preparing = f.store.attempts(planID).find((attempt) => attempt.id === acceptedAttempt!.id)!
  const repair = repairRecords.retainedRepairForAttempt(preparing)
  if (!repair) throw new Error("Retained repair record was not available after admission")
  journal.hold(
    f.store.plan(planID)!,
    `Sibling verification for task ${siblingAttempt!.task_id} remains under review`,
    ["audit", "reconcile", "cancel"],
  )
  expect(
    await repairRecords.retainedRepairPromptCurrent(f.store.plan(planID)!, preparing, repair),
  ).toBe("current")
  expect(f.store.plan(planID)?.reason).toContain("Sibling verification")
  expect(f.store.latestTransition<{ reason: string }>(planID, null, "BLOCKED")?.reason).toContain(
    "Sibling verification",
  )
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(priorPrompts)

  f.store.atomic((db) =>
    db
      .query("UPDATE runner_plans SET state='running',reason=NULL,version=version+1 WHERE id=?")
      .run(planID),
  )
  await f.runtime.tick()
  expect(f.store.attempts(planID).find((attempt) => attempt.id === preparing.id)?.state).toBe(
    "running",
  )
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(priorPrompts + 1)
  expect(f.store.attempts(planID)).toHaveLength(2)
})

test("retained repair waits for a project-capacity slot before reusing its worker", async () => {
  const { f, planID, task, original, artifact } = await acceptedAttemptFixture()
  setProjectSetting(f.store.repository, await f.runtime.delegatedAgentCapacity.key(), "limit", 1)
  const blocker = await f.runtime.delegatedAgentCapacity.ensureNativeQueued({
    parentSessionID: "lazers-parent",
    toolCallID: "retained-repair-capacity-blocker",
    agent: "research",
    description: "Hold the only project slot",
  })
  await f.runtime.delegatedAgentCapacity.waitForNative(blocker, new AbortController().signal)
  const promptsBeforeRepair = f.events.filter((event) => event.startsWith("prompt:")).length

  await f.runtime.command(
    {
      requestID: "retained-repair-capacity-queue",
      planID,
      action: "retained-repair",
      taskID: task.id,
      attemptID: original.id,
      artifact,
      reason: "Wait for the canonical-project slot before resuming this retained worker.",
    },
    "owner",
  )
  await f.runtime.tick()

  expect(f.store.attempts(planID)[0]).toMatchObject({ id: original.id, state: "preparing" })
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(promptsBeforeRepair)
  const waitingStatus = await f.runtime.delegatedAgentCapacity.settings()
  expect(waitingStatus).toMatchObject({
    active: 1,
    queued: 1,
    limit: 1,
  })

  await f.runtime.delegatedAgentCapacity.releaseNativeRequest(blocker)
  await f.runtime.tick()

  expect(f.store.attempts(planID)[0]).toMatchObject({ id: original.id, state: "running" })
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(
    promptsBeforeRepair + 1,
  )
})

test("retained repair queues across a scope conflict and resumes the same worker after restart", async () => {
  const { f, planID, task, original, artifact } = await acceptedAttemptFixture()
  const blockerTask = f.createTask("blocker", "blocker.txt", ["a.txt", "blocker.txt"])
  const blockerPlan = f.store.submit(
    f.inputFor([blockerTask], { requestID: "retained-repair-scope-blocker" }),
    "owner",
  )
  await runPlan(f, blockerPlan.planID, "run-retained-repair-scope-blocker")
  await f.runtime.tick()
  const blocker = f.store.attempts(blockerPlan.planID)[0]!
  Object.assign(f.sessions.get(blocker.session_id)!, {
    busy: true,
    turn: { inputID: blocker.message_id, state: "pending" },
  })
  const prompts = f.events.filter((event) => event.startsWith("prompt:")).length
  const sessions = f.events.filter((event) => event.startsWith("create:")).length
  const request = {
    requestID: "retained-repair-scope-queue",
    planID,
    action: "retained-repair" as const,
    taskID: task.id,
    attemptID: original.id,
    artifact,
    reason: "Resume this worker once the overlapping writer finishes.",
  }
  const receipt = await f.runtime.command(request, "owner")
  expect(receipt).toMatchObject({ status: "retained-repair-requested", attemptID: original.id })
  await f.runtime.tick()
  expect(f.store.attempts(planID)[0]).toMatchObject({ id: original.id, state: "preparing" })
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(prompts)

  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  await reopened.runtime.tick()
  expect(reopened.store.attempts(planID)[0]?.state).toBe("preparing")
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(prompts)
  expect(await reopened.runtime.command(request, "owner")).toEqual(receipt)

  f.completeWorker(blocker.session_id)
  await drive(reopened.runtime, 6)
  expect(reopened.store.attempts(blockerPlan.planID)[0]?.state).toBe("accepted")
  expect(reopened.store.attempts(planID)).toHaveLength(1)
  expect(reopened.store.attempts(planID)[0]).toMatchObject({
    id: original.id,
    session_id: original.session_id,
    workspace: original.workspace,
    state: "accepted",
    policy: original.policy,
  })
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(prompts + 1)
  expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(sessions)
})

test("narrowing a queued retained repair's unused overlap delivers its instruction, then prompts beside the writer", async () => {
  const { f, planID, task, original, artifact } = await acceptedAttemptFixture()
  const blockerTask = f.createTask("blocker", "blocker.txt", ["repair-notes.txt", "blocker.txt"])
  const blockerPlan = f.store.submit(
    f.inputFor([blockerTask], { requestID: "retained-repair-narrow-blocker" }),
    "owner",
  )
  await runPlan(f, blockerPlan.planID, "run-retained-repair-narrow-blocker")
  await f.runtime.tick()
  const blocker = f.store.attempts(blockerPlan.planID)[0]!
  Object.assign(f.sessions.get(blocker.session_id)!, {
    busy: true,
    turn: { inputID: blocker.message_id, state: "pending" },
  })
  expect(
    await f.runtime.command(
      {
        requestID: "retained-repair-narrow-queue",
        planID,
        action: "retained-repair",
        taskID: task.id,
        attemptID: original.id,
        artifact,
        reason: "Finish the remaining work in a.txt.",
      },
      "owner",
    ),
  ).toMatchObject({ status: "retained-repair-requested" })
  await f.runtime.tick()
  const queued = f.store.attempts(planID)[0]!
  expect(queued).toMatchObject({ id: original.id, state: "preparing" })
  expect(f.events).not.toContain(`prompt:${queued.message_id}`)

  // Removing a path still covering committed work stays refused; the unused overlap narrows.
  await expect(
    f.runtime.command(
      {
        requestID: "retained-repair-narrow-uncovered",
        planID,
        action: "amend-scope",
        taskID: task.id,
        scopeReplacement: ["repair-notes.txt"],
        reason: "Drop the committed path.",
      },
      "owner",
    ),
  ).rejects.toThrow("a.txt")
  const narrowed = (await f.runtime.command(
    {
      requestID: "retained-repair-narrow-unused",
      planID,
      action: "amend-scope",
      taskID: task.id,
      scopeReplacement: ["a.txt"],
      reason: "Release the unused overlap with the active writer.",
    },
    "owner",
  )) as { status: string; instructionUpdates: string[] }
  expect(narrowed).toMatchObject({ status: "scope-narrowed" })
  expect(narrowed.instructionUpdates).toHaveLength(1)
  await drive(f.runtime, 4)
  expect(f.instructions.get(original.session_id)?.get(`lazers-scope-${original.id}`)).toContain(
    '["a.txt"]',
  )
  expect(f.events).toContain(`prompt:${queued.message_id}`)
  expect(f.store.attempts(blockerPlan.planID)[0]?.state).toBe("running")
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.attempts(planID)[0]).toMatchObject({
    id: original.id,
    session_id: original.session_id,
    workspace: original.workspace,
  })
})

test("a retained repair that loses its reservation during prompt revalidation waits instead of holding", async () => {
  const { f, planID, task, original, artifact } = await acceptedAttemptFixture()
  const youngerTask = f.createTask("younger", "younger.txt", ["a.txt", "younger.txt"])
  const youngerPlan = f.store.submit(
    f.inputFor([youngerTask], { requestID: "retained-repair-younger-overlap" }),
    "owner",
  )
  await runPlan(f, youngerPlan.planID, "run-retained-repair-younger-overlap")
  await f.runtime.tick()
  f.completeWorker(f.store.attempts(youngerPlan.planID)[0]!.session_id)
  await drive(f.runtime, 8)
  expect(f.store.plan(youngerPlan.planID)?.state).toBe("accepted")
  const younger = f.store.attempts(youngerPlan.planID)[0]!
  Object.assign(f.sessions.get(younger.session_id)!, {
    busy: false,
    pendingInput: false,
    pendingPermissions: 0,
    pendingForms: 0,
    observationUnstable: false,
  })
  expect(
    await f.runtime.command(
      {
        requestID: "retained-repair-younger-overlap-request",
        planID: youngerPlan.planID,
        action: "retained-repair",
        taskID: youngerTask.id,
        attemptID: younger.id,
        artifact: younger.artifact!,
        reason: "Repair the younger overlapping task.",
      },
      "owner",
    ),
  ).toMatchObject({ status: "retained-repair-requested" })
  const prompts = () => f.events.filter((event) => event.startsWith("prompt:")).length
  const before = prompts()
  // The older overlapping repair is admitted while the younger one awaits its native worker.
  let older: unknown
  f.host.waitForSession = async (sessionID: string) => {
    if (older || sessionID !== younger.session_id) return
    older = await f.runtime.command(
      {
        requestID: "retained-repair-older-overlap-request",
        planID,
        action: "retained-repair",
        taskID: task.id,
        attemptID: original.id,
        artifact,
        reason: "Repair the older overlapping task.",
      },
      "owner",
    )
  }
  await f.runtime.tick()
  expect(older).toMatchObject({ status: "retained-repair-requested", attemptID: original.id })
  expect(f.store.plan(youngerPlan.planID)).toMatchObject({ state: "running", reason: null })
  expect(f.store.attempts(youngerPlan.planID)[0]).toMatchObject({
    id: younger.id,
    state: "preparing",
  })
  const youngerRepairMessage = f.store.attempts(youngerPlan.planID)[0]!.message_id
  expect(f.events).not.toContain(`prompt:${youngerRepairMessage}`)

  await drive(f.runtime, 10)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  expect(f.store.plan(youngerPlan.planID)?.state).toBe("accepted")
  expect(f.store.attempts(youngerPlan.planID)).toHaveLength(1)
  expect(f.store.attempts(youngerPlan.planID)[0]).toMatchObject({
    id: younger.id,
    session_id: younger.session_id,
    workspace: younger.workspace,
    state: "accepted",
  })
  expect(prompts()).toBe(before + 2)
})

test.each(["uncaptured-synthetic", "foreign-user", "running-shell"] as const)(
  "retained repair rejects %s input evidence before reserving the attempt",
  async (invalidInput) => {
    const { f, planID, task, original, artifact, worker } = await acceptedAttemptFixture()
    if (invalidInput === "uncaptured-synthetic" || invalidInput === "foreign-user") {
      const foreignInputID = SessionMessage.ID.create()
      worker.messages.push({
        id: foreignInputID,
        type: invalidInput === "foreign-user" ? "user" : "synthetic",
        text: "Unowned terminal input",
      })
      worker.turn = { inputID: foreignInputID, state: "completed" }
    } else {
      worker.turn = { inputID: original.message_id, state: "completed" }
      worker.runningShells = 1
    }

    await expect(
      f.runtime.command(
        {
          requestID: `reject-${invalidInput}-retained-repair`,
          planID,
          action: "retained-repair",
          taskID: task.id,
          attemptID: original.id,
          artifact,
          reason: "Reject terminal input without exact captured idle ownership.",
        },
        "owner",
      ),
    ).rejects.toThrow()
    expect(f.store.attempts(planID)).toHaveLength(1)
    expect(f.store.attempts(planID)[0]?.message_id).toBe(original.message_id)
    expect(f.store.latestRetainedRepair(planID, task.id)).toBeUndefined()
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
  },
)

test("retained repair revalidates the captured terminal input before prompting the original worker", async () => {
  const { f, planID, task, original, artifact, worker } = await acceptedAttemptFixture({
    syntheticTerminalInput: true,
  })
  const before = f.events.filter((event) => event.startsWith("prompt:")).length
  await f.runtime.command(
    {
      requestID: "reserve-captured-terminal-for-dispatch",
      planID,
      action: "retained-repair",
      taskID: task.id,
      attemptID: original.id,
      artifact,
      reason: "Repair only while the exact captured terminal input remains current.",
    },
    "owner",
  )
  const foreignInputID = SessionMessage.ID.create()
  worker.messages.push({ id: foreignInputID, type: "synthetic", text: "Unowned input" })
  worker.turn = { inputID: foreignInputID, state: "completed" }

  await f.runtime.tick()

  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.attempts(planID)[0]?.state).toBe("preparing")
  expect(f.store.plan(planID)?.state).toBe("blocked")
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(before)
})

test("native heartbeat failures retain structured holds without repeatedly reading context", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  const attempt = f.store.attempts(planID)[0]!
  const worker = f.sessions.get(attempt.session_id)!
  worker.busy = false
  worker.pendingInput = false
  worker.outcome = "failed"
  worker.idleAt = 1000
  worker.turn = { inputID: attempt.message_id, state: "completed" }

  const original = f.host.session
  let detailReads = 0
  f.host.session = async (id, options) => {
    const session = await original(id, options)
    if (id !== attempt.session_id || !session) return session
    if (options?.messages) {
      detailReads++
      return session
    }
    return { ...session, turn: undefined, messages: [] }
  }
  await f.runtime.tick()
  await f.runtime.tick()
  expect(detailReads).toBe(1)
  expect(f.store.latestTransition(planID, null, "BLOCKED")).toMatchObject({
    workerObservation: { inputID: attempt.message_id, outcome: "failed", idleAt: 1000 },
  })
  await f.runtime.command(
    {
      requestID: "resume-native-heartbeat-failure",
      planID,
      action: "resume",
      taskID: attempt.task_id,
      attemptID: attempt.id,
      reason: "Continue the exact failed worker",
    },
    "owner",
  )
  await f.runtime.tick()
  const resumed = f.store.attempts(planID)[0]!
  const readsBeforeNewFailure = detailReads
  worker.busy = false
  worker.pendingInput = false
  worker.outcome = "failed"
  worker.idleAt = 2000
  worker.turn = { inputID: resumed.message_id, state: "completed" }
  await f.runtime.tick()
  await f.runtime.tick()
  expect(detailReads).toBe(readsBeforeNewFailure + 1)
  expect(f.store.latestTransition(planID, null, "BLOCKED")).toMatchObject({
    workerObservation: { inputID: resumed.message_id, outcome: "failed", idleAt: 2000 },
  })
  expect(f.store.attempts(planID)).toHaveLength(1)
})

test("retained repair continuation preserves authority across process replacement and verifies the original attempt", async () => {
  const state = await acceptedRetainedRepairFixture()
  const { f, planID, task, attempt, artifact, repair, worker } = state
  const original = structuredClone(attempt)
  const nativeParentID = worker.parentID
  const nativeRoute = structuredClone(worker.model)
  worker.tokens = 777
  worker.tools = 23
  worker.cost = 2.5
  worker.busy = false
  worker.outcome = "interrupted"
  worker.turn = { inputID: repair.messageID, state: "interrupted" }

  await f.runtime.tick()
  expect(f.store.plan(planID)?.state).toBe("blocked")
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(2)

  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  const resume = {
    requestID: "resume-retained-repair-after-restart",
    planID,
    action: "resume" as const,
    taskID: task.id,
    attemptID: attempt.id,
    reason: "Continue the exact interrupted retained repair after process replacement.",
  }
  const receipt = await reopened.runtime.command(resume, "owner")
  expect(await reopened.runtime.command(resume, "owner")).toEqual(receipt)
  const resumed = reopened.store.attempts(planID)[0]!
  expect(receipt).toMatchObject({ status: "resuming" })
  expect(resumed).toMatchObject({
    id: original.id,
    state: "preparing",
    session_id: original.session_id,
    workspace: original.workspace,
    base_commit: original.base_commit,
    policy: original.policy,
    artifact,
    token_count: 777,
    tool_count: 23,
    cost: 2.5,
  })
  expect(resumed.message_id).not.toBe(repair.messageID)
  const resumeEvent = reopened.store
    .activity(planID, task.id)
    .filter((entry) => entry.event === "ATTEMPT_RESUMED")
    .at(-1)!
  expect(JSON.parse(resumeEvent.payload)).toMatchObject({
    attemptID: original.id,
    previousMessageID: repair.messageID,
    messageID: resumed.message_id,
    terminalInputID: repair.messageID,
    terminalOutcome: "interrupted",
    interruptedInputID: repair.messageID,
    retainedRepairContinuation: {
      schema: "lazers-retained-repair-continuation/v1",
      operationID: repair.operationID,
      owner: "owner",
    },
    usageRetained: true,
  })

  await reopened.runtime.tick()
  const continuationPrompt = reopened.store.effects(planID).find((effect) => {
    if (effect.kind !== "prompt") return false
    const payload = JSON.parse(effect.payload) as Record<string, unknown>
    return payload.messageID === resumed.message_id
  })!
  expect(continuationPrompt.state).toBe("completed")
  expect(worker).toMatchObject({
    id: original.session_id,
    parentID: nativeParentID,
    directory: original.workspace,
    model: nativeRoute,
    metadata: { lazersAttemptID: original.id },
  })
  expect(JSON.parse(continuationPrompt.payload)).toMatchObject({
    sessionID: original.session_id,
    messageID: resumed.message_id,
    workspace: original.workspace,
    repairID: repair.operationID,
    repairMessageID: repair.messageID,
    continuedFromInputID: repair.messageID,
  })
  expect(JSON.parse(continuationPrompt.receipt!)).toMatchObject({
    messageID: resumed.message_id,
    taskID: task.id,
    repairID: repair.operationID,
    continuedFromInputID: repair.messageID,
  })
  expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(3)
  expect(reopened.store.attempts(planID)).toHaveLength(1)

  f.completeWorker(original.session_id)

  await drive(reopened.runtime, 10)
  expect(reopened.store.plan(planID)?.state).toBe("accepted")
  expect(reopened.store.nodes(planID)[0]).toMatchObject({ task_id: task.id, state: "accepted" })
  expect(reopened.store.attempts(planID)).toHaveLength(1)
  expect(reopened.store.attempts(planID)[0]).toMatchObject({
    id: original.id,
    session_id: original.session_id,
    workspace: original.workspace,
    base_commit: original.base_commit,
    policy: original.policy,
    token_count: 777,
    tool_count: 23,
    cost: 2.5,
  })
  expect(
    reopened.store.effects(planID).find((effect) => effect.kind === "verify:content"),
  ).toMatchObject({ state: "completed" })
  expect(
    reopened.store.effects(planID).find((effect) => effect.kind === "graph-verify:combined"),
  ).toMatchObject({ state: "completed" })
  expect(reopened.store.latestRetainedRepair<{ artifact: string }>(planID, task.id)?.artifact).toBe(
    artifact,
  )
})

test("a pre-existing retained-repair fence failure recovers the exact cancelled reservation without losing dirty work", async () => {
  const { f, planID, task, attempt, repair, reopened, failedReservation } =
    await reproduceLegacyRetainedRepairFenceFailure()
  const worker = f.sessions.get(attempt.session_id)!
  const nativeParentID = worker.parentID
  const nativeRoute = structuredClone(worker.model)

  const dirtyWork = "unsaved retained-repair progress\n"
  writeFileSync(join(attempt.workspace, "repair-notes.txt"), dirtyWork)
  git(attempt.workspace, ["add", "repair-notes.txt"])
  const recoveryCommand = {
    requestID: "recover-retained-repair-fence-failure",
    planID,
    action: "resume" as const,
    taskID: task.id,
    attemptID: attempt.id,
    reason: "Recover the original retained repair after its proven runtime fence failure.",
  }
  const recovered = await reopened.runtime.command(recoveryCommand, "owner")
  expect(await reopened.runtime.command(recoveryCommand, "owner")).toEqual(recovered)
  expect(recovered).toMatchObject({ status: "retained-repair-recovered", attemptID: attempt.id })
  const resumed = reopened.store.attempts(planID)[0]!
  expect(resumed).toMatchObject({
    id: attempt.id,
    state: "preparing",
    session_id: attempt.session_id,
    workspace: attempt.workspace,
    base_commit: attempt.base_commit,
    policy: attempt.policy,
    artifact: attempt.artifact,
    token_count: 777,
    tool_count: 23,
    cost: 2.5,
  })
  expect(resumed.message_id).not.toBe(failedReservation.message_id)
  expect(readFileSync(join(attempt.workspace, "repair-notes.txt"), "utf8")).toBe(dirtyWork)
  const recoveryEvent = reopened.store
    .activity(planID, task.id)
    .filter((entry) => entry.event === "ATTEMPT_RESUMED")
    .at(-1)!
  expect(JSON.parse(recoveryEvent.payload)).toMatchObject({
    attemptID: attempt.id,
    previousMessageID: failedReservation.message_id,
    messageID: resumed.message_id,
    terminalInputID: repair.messageID,
    interruptedInputID: repair.messageID,
    retainedRepairRecovery: {
      schema: "lazers-retained-repair-recovery/v1",
      operationID: repair.operationID,
      failedMessageID: failedReservation.message_id,
      interruptedInputID: repair.messageID,
      owner: "owner",
    },
    usageRetained: true,
  })

  await reopened.runtime.tick()
  const prompt = reopened.store.effects(planID).find((effect) => {
    if (effect.kind !== "prompt") return false
    return (JSON.parse(effect.payload) as { messageID?: unknown }).messageID === resumed.message_id
  })!
  expect(prompt.state).toBe("completed")
  expect(worker).toMatchObject({
    id: attempt.session_id,
    parentID: nativeParentID,
    directory: attempt.workspace,
    model: nativeRoute,
    metadata: { lazersAttemptID: attempt.id },
  })
  expect(JSON.parse(prompt.receipt!)).toMatchObject({
    messageID: resumed.message_id,
    repairID: repair.operationID,
    continuedFromInputID: repair.messageID,
  })
  expect(readFileSync(join(attempt.workspace, "repair-notes.txt"), "utf8")).toBe(dirtyWork)
  expect(reopened.store.attempts(planID)).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("create:"))).toHaveLength(1)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(3)
})

test.each([
  { name: "initial repair reservation", reconciledReservation: false },
  { name: "reconciled prompt-guard reservation", reconciledReservation: true },
])(
  "an unprompted retained repair survives failed generic recovery and reconciliation with authentic predecessor lineage after $name",
  async ({ reconciledReservation }) => {
    const state = await reproduceUnpromptedRetainedRepairFenceFailure({ reconciledReservation })
    const { f, planID, task, attempt, repair, reopened, failedReservation, worker, artifact } =
      state
    const promptsBeforeRecovery = f.events.filter((event) => event.startsWith("prompt:"))
    expect(promptsBeforeRecovery).toHaveLength(1)
    expect(worker.messages.some((message) => message.id === failedReservation.message_id)).toBe(
      false,
    )

    const generic = recoveryCommand(state, "generic-resume-without-attempt")
    delete (generic as Partial<typeof generic>).attemptID
    await expect(reopened.runtime.command(generic, "owner")).rejects.toThrow()
    await expect(
      reopened.runtime.command(
        {
          requestID: "non-owner-cancel-after-fence",
          planID,
          action: "cancel",
          reason: "This caller cannot cancel the retained repair.",
        },
        "not-owner",
      ),
    ).rejects.toThrow()

    await reopened.runtime.command(
      { requestID: "reconcile-cancelled-reservation", planID, action: "reconcile" },
      "owner",
    )
    await reopened.runtime.tick()
    expect(reopened.store.plan(planID)).toMatchObject({
      state: "blocked",
      reason: `Task ${task.id}: cancelled`,
    })
    expect(reopened.store.latestTransition(planID, null, "RECONCILE_REQUESTED")).toBeDefined()
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
    const promptNotDispatched = reopened.store
      .activity(planID, task.id)
      .findLast((entry) => entry.event === "PROMPT_NOT_DISPATCHED")

    const recovered = await reopened.runtime.command(
      recoveryCommand(state, "recover-unprompted-retained-repair"),
      "owner",
    )
    expect(recovered).toMatchObject({ status: "retained-repair-recovered", attemptID: attempt.id })
    const resumed = reopened.store.attempts(planID)[0]!
    expect(reopened.store.attempts(planID)).toHaveLength(1)
    expect(resumed).toMatchObject({
      id: attempt.id,
      state: "preparing",
      session_id: attempt.session_id,
      workspace: attempt.workspace,
      base_commit: attempt.base_commit,
      policy: attempt.policy,
      artifact,
      token_count: attempt.token_count,
      tool_count: attempt.tool_count,
      cost: attempt.cost,
    })
    const recoveryEvent = reopened.store
      .activity(planID, task.id)
      .filter((entry) => entry.event === "ATTEMPT_RESUMED")
      .at(-1)!
    expect(JSON.parse(recoveryEvent.payload)).toMatchObject({
      attemptID: attempt.id,
      previousMessageID: failedReservation.message_id,
      messageID: resumed.message_id,
      terminalInputID: repair.nativeInputID,
      terminalOutcome: "succeeded",
      retainedRepairRecovery: {
        schema: "lazers-retained-repair-recovery/v2",
        preAdmissionFenceFailure: true,
        operationID: repair.operationID,
        reservedRepairMessageID: repair.messageID,
        predecessorMessageID: repair.previousMessageID,
        nativeInputID: repair.nativeInputID,
        terminalOutcome: "succeeded",
        failedReservationTransitionID: promptNotDispatched?.id ?? null,
        unpromptedMessageIDs: promptNotDispatched
          ? [repair.messageID, failedReservation.message_id]
          : [repair.messageID],
      },
      usageRetained: true,
    })

    await reopened.runtime.tick()
    const prompt = reopened.store.effects(planID).find((effect) => {
      if (effect.kind !== "prompt") return false
      return (
        (JSON.parse(effect.payload) as { messageID?: unknown }).messageID === resumed.message_id
      )
    })!
    expect(prompt.state).toBe("completed")
    expect(worker.messages.filter((message) => message.id === resumed.message_id)).toHaveLength(1)
    expect(JSON.parse(prompt.receipt!)).toMatchObject({
      messageID: resumed.message_id,
      taskID: task.id,
      repairID: repair.operationID,
      repairMessageID: repair.messageID,
      continuedFromInputID: repair.nativeInputID,
    })
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(2)
    await drive(reopened.runtime, 10)
    expect(reopened.store.attempts(planID)).toHaveLength(1)
    expect(reopened.store.attempts(planID)[0]).toMatchObject({
      id: attempt.id,
      session_id: attempt.session_id,
      workspace: attempt.workspace,
      token_count: attempt.token_count,
      tool_count: attempt.tool_count,
      cost: attempt.cost,
    })
    expect(
      reopened.store.effects(planID).find((effect) => effect.kind === "verify:content"),
    ).toMatchObject({ state: "completed" })
  },
)

test.each([
  {
    name: "owner authority",
    mutate: (state: UnpromptedFenceState) => {
      const transition = state.reopened.store
        .activity(state.planID, state.task.id)
        .findLast((entry) => entry.event === "RETAINED_REPAIR_REQUESTED")!
      const payload = JSON.parse(transition.payload) as Record<string, unknown>
      payload.owner = "different-owner"
      state.reopened.store.atomic((db) =>
        db
          .query("UPDATE runner_transitions SET payload=? WHERE id=?")
          .run(JSON.stringify(payload), transition.id),
      )
    },
  },
  {
    name: "repair artifact",
    mutate: (state: UnpromptedFenceState) => {
      const transition = state.reopened.store
        .activity(state.planID, state.task.id)
        .findLast((entry) => entry.event === "RETAINED_REPAIR_REQUESTED")!
      const payload = JSON.parse(transition.payload) as Record<string, unknown>
      payload.artifact = "f".repeat(40)
      state.reopened.store.atomic((db) =>
        db
          .query("UPDATE runner_transitions SET payload=? WHERE id=?")
          .run(JSON.stringify(payload), transition.id),
      )
    },
  },
  {
    name: "native route",
    mutate: (state: UnpromptedFenceState) => {
      state.worker.model = { providerID: "openai", id: "changed-recovery-route" }
    },
  },
  {
    name: "native workspace",
    mutate: (state: UnpromptedFenceState) => {
      state.worker.directory = `${state.attempt.workspace}-changed`
    },
  },
  {
    name: "admitted reservation input",
    mutate: (state: UnpromptedFenceState) => {
      state.worker.messages.push({
        id: state.repair.messageID,
        text: "This reservation reached the worker.",
      })
    },
  },
  {
    name: "live worker input",
    mutate: (state: UnpromptedFenceState) => {
      state.worker.pendingInput = true
    },
  },
  {
    name: "uncertain prompt effect",
    mutate: (state: UnpromptedFenceState) => {
      const effect = state.reopened.store
        .effects(state.planID)
        .find((candidate) => candidate.kind === "prompt")!
      state.reopened.store.atomic((db) =>
        db.query("UPDATE runner_effects SET state='uncertain' WHERE id=?").run(effect.id),
      )
    },
  },
  {
    name: "unproven prompt-guard receipt",
    reconciledReservation: true,
    mutate: (state: UnpromptedFenceState) => {
      const effect = state.reopened.store.effects(state.planID).find((candidate) => {
        if (candidate.kind !== "prompt") return false
        return (
          (JSON.parse(candidate.payload) as { messageID?: unknown }).messageID ===
          state.repair.messageID
        )
      })!
      state.reopened.store.atomic((db) =>
        db
          .query("UPDATE runner_effects SET receipt=? WHERE id=?")
          .run(JSON.stringify({ notSent: true, reason: "Unverified non-dispatch" }), effect.id),
      )
    },
  },
])(
  "unprompted retained-repair recovery rejects changed $name evidence",
  async ({ mutate, reconciledReservation = false }) => {
    const state = await reproduceUnpromptedRetainedRepairFenceFailure({ reconciledReservation })
    const before = recoveryAdmissionSnapshot(state)
    mutate(state)
    await expect(
      state.reopened.runtime.command(
        recoveryCommand(state, `reject-unprompted-${crypto.randomUUID()}`),
        "owner",
      ),
    ).rejects.toThrow()
    expectNoRecoveryAdmission(state, before)
  },
)

test("an owner cancellation remains nonrecoverable for an unprompted retained repair", async () => {
  const state = await reproduceUnpromptedRetainedRepairFenceFailure()
  await state.reopened.runtime.command(
    {
      requestID: "cancel-unprompted-retained-repair",
      planID: state.planID,
      action: "cancel",
      reason: "Do not continue this retained repair.",
    },
    "owner",
  )
  expect(state.reopened.store.plan(state.planID)?.state).toBe("cancelling")
  expect(
    state.reopened.store.latestTransition(state.planID, null, "CANCEL_REQUESTED"),
  ).toBeDefined()
  const beforeResume = recoveryAdmissionSnapshot(state)
  await expect(
    state.reopened.runtime.command(
      recoveryCommand(state, "resume-after-unprompted-owner-cancel"),
      "owner",
    ),
  ).rejects.toThrow()
  expect(state.reopened.store.plan(state.planID)?.state).toBe("cancelling")
  expectNoRecoveryAdmission(state, beforeResume)
})

test("retained repair recovery preserves dirty progress that changes during native revalidation", async () => {
  const state = await reproduceLegacyRetainedRepairFenceFailure()
  const path = join(state.attempt.workspace, "repair-progress.txt")
  writeFileSync(path, "earlier progress\n")
  const originalSession = state.f.host.session
  let ownerReads = 0
  state.f.host.session = async (sessionID, options) => {
    if (sessionID === "owner" && ++ownerReads === 3) writeFileSync(path, "new useful progress\n")
    return originalSession(sessionID, options)
  }
  try {
    const result = await state.reopened.runtime.command(
      recoveryCommand(state, "recover-with-new-dirty-progress"),
      "owner",
    )
    expect(result).toMatchObject({
      status: "retained-repair-recovered",
      attemptID: state.attempt.id,
    })
    expect(ownerReads).toBeGreaterThanOrEqual(2)
    expect(readFileSync(path, "utf8")).toBe("new useful progress\n")
    expect(state.reopened.store.attempts(state.planID)).toHaveLength(1)
    expect(state.reopened.store.attempts(state.planID)[0]).toMatchObject({
      id: state.attempt.id,
      session_id: state.attempt.session_id,
      workspace: state.attempt.workspace,
      state: "preparing",
      token_count: 777,
      tool_count: 23,
      cost: 2.5,
    })
  } finally {
    state.f.host.session = originalSession
  }
})

test("an owner cancellation after the fence failure is not eligible for retained-repair recovery", async () => {
  const { f, planID, task, attempt, reopened } = await reproduceLegacyRetainedRepairFenceFailure()
  const promptsBeforeCancel = f.events.filter((event) => event.startsWith("prompt:")).length
  await reopened.runtime.command(
    {
      requestID: "cancel-retained-repair-after-fence-failure",
      planID,
      action: "cancel",
      reason: "Do not continue this retained repair.",
    },
    "owner",
  )
  const cancellation = reopened.store.plan(planID)!
  expect(cancellation.state).toBe("cancelling")
  expect(reopened.store.latestTransition(planID, null, "CANCEL_REQUESTED")).toBeDefined()
  await expect(
    reopened.runtime.command(
      {
        requestID: "resume-after-actual-cancellation",
        planID,
        action: "resume",
        taskID: task.id,
        attemptID: attempt.id,
        reason: "This actual cancellation must not be recovered.",
      },
      "owner",
    ),
  ).rejects.toThrow()
  expect(reopened.store.plan(planID)?.state).toBe("cancelling")
  expect(reopened.store.attempts(planID)).toHaveLength(1)
  expect(reopened.store.attempts(planID)[0]).toMatchObject({ id: attempt.id, state: "cancelled" })
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(promptsBeforeCancel)
})

test.each([
  {
    name: "native route",
    caller: "owner",
    mutate: (state: LegacyFenceState) => {
      state.worker.model = { providerID: "openai", id: "wrong-recovery-route" }
    },
  },
  {
    name: "repair artifact",
    caller: "owner",
    mutate: (state: LegacyFenceState) => {
      const transition = state.reopened.store
        .activity(state.planID, state.task.id)
        .filter((entry) => entry.event === "RETAINED_REPAIR_REQUESTED")
        .at(-1)!
      const payload = JSON.parse(transition.payload) as Record<string, unknown>
      payload.artifact = "f".repeat(40)
      state.reopened.store.atomic((db) =>
        db
          .query("UPDATE runner_transitions SET payload=? WHERE id=?")
          .run(JSON.stringify(payload), transition.id),
      )
    },
  },
  {
    name: "owner",
    caller: "not-the-plan-owner",
    mutate: () => {},
  },
  {
    name: "uncertain effect",
    caller: "owner",
    mutate: (state: LegacyFenceState) => {
      const check = state.reopened.store
        .effects(state.planID)
        .find((effect) => effect.kind === "verify:content")!
      state.reopened.store.atomic((db) =>
        db.query("UPDATE runner_effects SET state='uncertain' WHERE id=?").run(check.id),
      )
    },
  },
  {
    name: "pending executable controls",
    caller: "owner",
    mutate: (state: LegacyFenceState) => {
      Object.assign(state.worker, {
        pendingInput: true,
        pendingPermissions: 1,
        pendingForms: 1,
      })
    },
  },
])(
  "registered retained-repair recovery rejects a mismatched $name",
  async ({ name, caller, mutate }) => {
    const state = await reproduceLegacyRetainedRepairFenceFailure()
    mutate(state)
    const before = recoveryAdmissionSnapshot(state)
    await expect(
      state.reopened.runtime.command(
        recoveryCommand(state, `reject-retained-repair-${name}-${crypto.randomUUID()}`),
        caller,
      ),
    ).rejects.toThrow()
    expectNoRecoveryAdmission(state, before)
  },
)

test.each(["revision", "project"] as const)(
  "registered retained-repair recovery rechecks changed task %s after deferred native revalidation",
  async (binding) => {
    const state = await reproduceLegacyRetainedRepairFenceFailure()
    const before = recoveryAdmissionSnapshot(state)
    const paused = await pauseRecoveryAtWorktrees(state, `deferred-task-${binding}`)
    try {
      const task = state.f.repository.get(state.task.id)!
      const changed = structuredClone(task)
      if (binding === "revision") changed.revision += 1
      else changed.provenance.projectID = "foreign-project"
      state.f.repository.atomic((db) =>
        db
          .query("UPDATE tasks SET body=? WHERE project_directory=? AND id=?")
          .run(JSON.stringify(changed), state.f.repository.projectDirectory, state.task.id),
      )
    } finally {
      paused.release()
    }
    await expect(paused.pending).rejects.toThrow()
    expectNoRecoveryAdmission(state, before)
  },
)

test("registered retained-repair recovery rechecks task disposition after deferred native revalidation", async () => {
  const state = await reproduceLegacyRetainedRepairFenceFailure()
  const before = recoveryAdmissionSnapshot(state)
  const paused = await pauseRecoveryAtWorktrees(state, "deferred-task-disposition")
  try {
    expect(
      state.f.repository.recordDisposition(
        {
          taskID: state.task.id,
          requestID: "dispose-during-retained-recovery",
          disposition: "rejected",
          reason: "The task is obsolete while native recovery validation is pending.",
          evidence: [{ kind: "human", reference: "Deferred recovery race regression" }],
        },
        { sessionID: "owner", agent: "architect" },
      ).status,
    ).toBe("recorded")
    expect(state.reopened.store.plan(state.planID)?.version).toBe(before.version)
  } finally {
    paused.release()
  }
  await expect(paused.pending).rejects.toThrow()
  expectNoRecoveryAdmission(state, before)
})

test("registered retained-repair recovery loses to an owner reassignment during deferred native revalidation", async () => {
  const state = await reproduceLegacyRetainedRepairFenceFailure()
  const { f, reopened, planID, attempt } = state
  const owner = f.sessions.get("owner")!
  f.sessions.set("owner-b", { ...structuredClone(owner), id: "owner-b" })
  const paused = await pauseRecoveryAtWorktrees(state, "recovery-raced-by-reassign")
  const originalResumes = reopened.store
    .activity(planID, state.task.id)
    .filter((entry) => entry.event === "ATTEMPT_RESUMED").length
  const originalPrompts = f.events.filter((event) => event.startsWith("prompt:")).length
  try {
    await reopened.runtime.command(
      {
        requestID: "reassign-during-retained-recovery",
        planID,
        action: "reassign",
        targetSessionID: "owner-b",
        reason: "Reassign while original-worker recovery is awaiting native evidence.",
      },
      "owner",
    )
  } finally {
    paused.release()
  }
  await expect(paused.pending).rejects.toThrow()
  expect(reopened.store.plan(planID)).toMatchObject({ owner: "owner-b", state: "blocked" })
  expect(reopened.store.attempts(planID)).toHaveLength(1)
  expect(reopened.store.attempts(planID)[0]).toMatchObject({
    id: attempt.id,
    state: "cancelled",
    message_id: state.failedReservation.message_id,
    session_id: attempt.session_id,
    workspace: attempt.workspace,
    base_commit: attempt.base_commit,
    policy: attempt.policy,
  })
  expect(
    reopened.store
      .activity(planID, state.task.id)
      .filter((entry) => entry.event === "ATTEMPT_RESUMED"),
  ).toHaveLength(originalResumes)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(originalPrompts)
})

test("registered retained-repair recovery rejects a native input that changes between revalidation reads", async () => {
  const state = await reproduceLegacyRetainedRepairFenceFailure()
  const before = recoveryAdmissionSnapshot(state)
  const ownerRead = deferred<void>()
  const releaseOwnerRead = deferred<void>()
  const originalSession = state.f.host.session
  let ownerReads = 0
  state.f.host.session = async (sessionID, options) => {
    if (sessionID === "owner" && ++ownerReads === 3) {
      ownerRead.resolve()
      await releaseOwnerRead.promise
    }
    return originalSession(sessionID, options)
  }
  const pending = state.reopened.runtime.command(
    recoveryCommand(state, "recovery-raced-by-native-input"),
    "owner",
  )
  try {
    await ownerRead.promise
    state.worker.messages.push({
      id: "msg-new-native-input",
      type: "user",
      text: "A newer native input arrived during recovery revalidation.",
    })
    state.worker.outcome = "interrupted"
    state.worker.turn = { inputID: "msg-new-native-input", state: "interrupted" }
  } finally {
    releaseOwnerRead.resolve()
    state.f.host.session = originalSession
  }
  await expect(pending).rejects.toThrow()
  expectNoRecoveryAdmission(state, before)
})
