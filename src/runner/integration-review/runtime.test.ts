import { retainedVerification, saveRetainedVerification } from "../retained-verification/store.ts"
import { installTaskPhases, taskPhase } from "../task-phase.ts"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, spyOn, test } from "bun:test"
import { getTaskDetail } from "../../tasks/stream-query.ts"
import { inspectTrajectory } from "../../trajectory/read.ts"
import { git } from "../artifacts.ts"
import { WORKTREE_CLEANUP_FALLBACK_MS } from "../runtime-helpers.ts"
import { inspectPlan } from "../inspection.ts"
import {
  acceptIntegrationReview,
  advanceIntegrationReviews,
  drive,
  fixture,
  includeArtifact,
  registeredIntegrationReview,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import type { HostSession } from "../host.ts"
import { IntegrationReviewStore } from "./store.ts"
import { assertModelSwitchSession } from "../owned-model-switch.ts"
import { upsertCommitHandoff } from "../commit-handoff-store.ts"

useRuntimeFixtureCleanup()

test("authorized stopped review route change recovers the same review, session and worktree after a lost acknowledgement", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  f.auditor.report = () => undefined
  await review.round("start")
  await advanceIntegrationReviews(f)
  const stopped = review.current()
  expect(stopped.state).toBe("stopped")
  const session = f.sessions.get(stopped.sessionID!)!
  Object.assign(session, { pendingInput: false, pendingPermissions: 0, pendingForms: 0 })
  let switches = 0
  f.host.switchModel = async (input) => {
    await input.confirm()
    assertModelSwitchSession(session, input)
    switches++
    session.model = input.to
    throw new Error("native acknowledgement lost after commit")
  }
  const to = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }
  const command = {
    requestID: "review-authorized-model",
    action: "change-model",
    reviewID: stopped.id,
    expectedModel: stopped.model,
    model: to,
    reason: "Justin authorized Sol high for retained Auditors",
  }
  expect(await review.control.execute(command)).toMatchObject({ status: "review-model-changed" })
  await review.control.execute(command)
  expect(switches).toBe(1)
  expect(review.current()).toMatchObject({
    id: stopped.id,
    sessionID: stopped.sessionID,
    workspace: stopped.workspace,
    state: "stopped",
    round: stopped.round,
    model: to,
  })
  const resumed = await review.round("resume", "Continue the same review on the authorized route.")
  expect(resumed).toMatchObject({
    sessionID: stopped.sessionID,
    workspace: stopped.workspace,
    round: stopped.round + 1,
    model: to,
  })
  expect(creations(f)).toHaveLength(1)
})

for (const refused of ["busy", "foreign", "mismatch", "cancelled"] as const)
  test(`stopped review model change refuses ${refused} without native delivery`, async () => {
    const { f, plan } = await mergedCandidate()
    const review = await stage(f, plan.id)
    f.auditor.report = () => undefined
    await review.round("start")
    await advanceIntegrationReviews(f)
    const stopped = review.current()
    const session = f.sessions.get(stopped.sessionID!)!
    Object.assign(session, { pendingInput: false, pendingPermissions: 0, pendingForms: 0 })
    let sends = 0
    f.host.switchModel = async () => {
      sends++
    }
    if (refused === "busy") session.busy = true
    if (refused === "foreign") session.metadata = { lazersIntegrationReviewID: "foreign" }
    if (refused === "mismatch") session.model = { providerID: "foreign", id: "foreign" }
    if (refused === "cancelled")
      await f.runtime.command(
        { requestID: "cancel-model-test", planID: plan.id, action: "cancel" },
        "owner",
      )
    await expect(
      review.control.execute({
        requestID: "refused-review-model",
        action: "change-model",
        reviewID: stopped.id,
        expectedModel: stopped.model,
        model: { providerID: "openai", id: "gpt-6.1-sol", variant: "high" },
        reason: "Explicit authorization does not override ownership or cancellation",
      }),
    ).rejects.toThrow()
    expect(sends).toBe(0)
    expect(review.current().model).toEqual(stopped.model)
  })

type F = ReturnType<typeof fixture>

async function acceptedCandidate(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture({ commit: true, taskFiles: [{ name: "a", path: "a.txt" }], ...options })
  await runPlan(f)
  await drive(f.runtime)
  const plan = f.store.plan(f.receipt.planID)!
  expect(plan.state).toBe("accepted")
  return { f, plan }
}

async function mergedCandidate(options: Parameters<typeof fixture>[0] = {}) {
  const accepted = await acceptedCandidate(options)
  git(accepted.f.root, ["merge", "--ff-only", accepted.plan.artifact!])
  return accepted
}

const commit = (directory: string, path: string, message: string) => {
  writeFileSync(join(directory, path), `${message}\n`)
  git(directory, ["add", path])
  git(directory, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    message,
  ])
  return git(directory, ["rev-parse", "HEAD"])
}

const land = (f: F, planID: string, artifact: string, taskID?: string) =>
  f.runtime.command(
    {
      requestID: `land-${crypto.randomUUID()}`,
      planID,
      action: "integrated",
      ...(taskID ? { taskID } : {}),
      artifact,
      targetBranch: "main",
      reason: "Architect lands the reviewed candidate.",
    },
    "owner",
  )

async function stage(
  f: F,
  planID: string,
  options: { taskID?: string; candidate?: string; targetBranch?: string } = {},
) {
  const artifact = options.taskID
    ? f.store.nodes(planID).find((node) => node.task_id === options.taskID)!.artifact!
    : f.store.plan(planID)!.artifact!
  const control = await registeredIntegrationReview(f.runtime)
  const { review } = (await control.execute({
    requestID: `stage-${crypto.randomUUID()}`,
    action: "stage",
    planID,
    targetBranch: "main",
    ...options,
    artifact,
    reason: "Stage the accepted candidate.",
  })) as { review: { id: string } }
  const request = (action: string, reason?: string) =>
    control.execute({
      requestID: `${action}-${crypto.randomUUID()}`,
      action,
      reviewID: review.id,
      ...(reason ? { reason } : {}),
    })
  return {
    control,
    artifact,
    reviewID: review.id,
    request,
    current: () => new IntegrationReviewStore(f.repository).get(review.id)!,
    round: async (action: "start" | "resume", reason?: string) => {
      await request(action, reason)
      await advanceIntegrationReviews(f)
      return new IntegrationReviewStore(f.repository).get(review.id)!
    },
  }
}

const prompts = (f: F) => f.events.filter((event) => event.startsWith("prompt-auditor:"))

function landingReceipts(f: F, planID: string) {
  return f.repository.read((db) =>
    db
      .query<{ payload: string }, [string]>(
        `SELECT payload FROM runner_transitions
         WHERE plan_id=? AND task_id IS NULL AND event='INTEGRATION_RECORDED' ORDER BY id`,
      )
      .all(planID)
      .map(({ payload }) => JSON.parse(payload) as Record<string, unknown>),
  )
}

// Runtime check receipts are artifact-bound; this candidate leaves the review with checks to cover.
const candidateWithoutReusableReceipts = (f: F) =>
  commit(f.root, "uncovered-review.txt", "Candidate without reusable checks")

const landWithReview = (
  f: F,
  planID: string,
  artifact: string,
  integrationReviewID: string,
  requestID: string,
  targetBranch = "main",
) =>
  f.runtime.command(
    {
      requestID,
      planID,
      action: "integrated",
      artifact,
      targetBranch,
      reason: "Architect refreshes the cleanup-blocked landing receipt.",
      integrationReviewID,
    },
    "owner",
  )

async function cleanupBlockedLanding() {
  const { f, plan } = await mergedCandidate()
  const first = await stage(f, plan.id)
  await first.round("start")
  const auditor = f.sessions.get(first.current().sessionID!)!
  auditor.busy = true
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  const firstReceipt = landingReceipts(f, plan.id).at(-1)!

  // Plain cleanup retries keep the original review receipt.
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  const receiptsAfterRetry = landingReceipts(f, plan.id)
  expect(receiptsAfterRetry.at(-1)).toMatchObject({
    integrationReviewID: first.reviewID,
    auditorFinalCommit: firstReceipt.auditorFinalCommit,
  })
  return { f, plan, first, auditor, firstReceipt, receiptsAfterRetry }
}

test("a landing needs the review of its own candidate and scope", async () => {
  const { f, plan } = await mergedCandidate()
  const node = f.store.nodes(plan.id)[0]!
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow("No complete Auditor review")
  await expect(land(f, plan.id, node.artifact!, node.task_id)).rejects.toThrow(
    "No complete Auditor review",
  )
  const review = await acceptIntegrationReview(f, { planID: plan.id, taskID: node.task_id })
  expect(await land(f, plan.id, node.artifact!, node.task_id)).toMatchObject({
    status: "task-integration-recorded",
  })
  expect(new IntegrationReviewStore(f.repository).get(review.id)?.state).toBe("landed")
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow("No complete Auditor review")
})

test("another project Architect can record a settled landing without taking over plan delivery", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  await review.round("start")
  f.sessions.set("second", { ...f.sessions.get("owner")!, id: "second" })
  await f.runtime.command(
    {
      requestID: "land-by-second",
      planID: plan.id,
      action: "integrated",
      artifact: plan.artifact!,
      targetBranch: "main",
      reason: "I reviewed the candidate and accept it.",
    },
    "second",
  )
  expect(f.store.plan(plan.id)?.owner).toBe("owner")
  const history = new IntegrationReviewStore(f.repository).history(review.current())
  expect(history.items.find((entry) => entry.event === "landed")).toMatchObject({ actor: "second" })
})

test("a candidate is reviewed before it is on the target and lands after unrelated movement", async () => {
  const { f, plan } = await acceptedCandidate()
  const review = await stage(f, plan.id)
  expect(await review.round("start")).toMatchObject({ state: "reported", problems: [] })
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow()

  commit(f.root, "sibling.txt", "Unrelated landing before")
  includeArtifact(f, plan.artifact!)
  commit(f.root, "later.txt", "Unrelated landing after")
  expect(await land(f, plan.id, plan.artifact!)).toMatchObject({ status: "cleanup-requested" })
  expect(review.current()).toMatchObject({
    state: "landed",
    detail: "Architect lands the reviewed candidate.",
  })
})

test("a review runs on ticks to its report, is readable everywhere, and holds cleanup until quiet", async () => {
  let now = Date.now()
  const { f, plan } = await mergedCandidate({ now: () => now })
  const review = await stage(f, plan.id)
  await review.request("start")
  expect(review.current()).toMatchObject({ state: "running", round: 1 })
  await f.runtime.tick()
  const reported = review.current()
  expect(reported).toMatchObject({ state: "reported", problems: [] })
  expect(f.notifications.some(({ text }) => text.includes(review.reviewID))).toBe(true)
  // The worktree is a journaled, fenced runner effect the plan's other work never waits on.
  const effect = f.store
    .effects(plan.id)
    .find(({ kind }) => kind === "integration-review-worktree")!
  expect(effect.state).toBe("completed")
  expect(effect.fence).toBeGreaterThan(0)

  const expected = expect.objectContaining({
    phase: "reported",
    session: expect.objectContaining({ id: reported.sessionID, round: 1 }),
    actions: ["inspect", "resume", "reject"],
  })
  expect(inspectPlan(f.store, { planID: plan.id, full: true })).toMatchObject({
    integrationReviews: [expected],
  })
  expect(await getTaskDetail(f.repository, { taskID: f.tasks[0]!.id })).toMatchObject({
    integrationReviews: [expected],
  })
  const trajectory = await inspectTrajectory(
    f.store,
    { session: async () => null },
    f.runtime.projectID,
    { taskID: f.tasks[0]!.id, limit: 20 },
    new Uint8Array([1]),
  )
  expect(trajectory.plans[0]?.integrationReviews).toMatchObject([
    { phase: "reported", finalCommit: reported.finalCommit },
  ])

  const workspace = reported.workspace!
  const auditor = f.sessions.get(reported.sessionID!)!
  auditor.busy = true
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(existsSync(workspace)).toBe(true)
  // Recording the same landing again needs no second review.
  await land(f, plan.id, plan.artifact!)
  auditor.busy = false
  auditor.observationUnstable = true
  now += 5_001
  await f.runtime.tick()
  expect(existsSync(workspace)).toBe(true)
  auditor.observationUnstable = false
  now += 60_001
  await f.runtime.tick()
  now += 60_001
  await f.runtime.tick()
  expect(existsSync(workspace)).toBe(false)
  expect(f.store.plan(plan.id)?.state).toBe("integrated")
  expect(await f.host.worktrees()).toEqual([f.root])
})

test("an Auditor cannot report a passing review while its worktree is dirty", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  f.auditor.report = (report, input) => {
    writeFileSync(join(input.directory, "uncommitted-auditor-note.txt"), "keep me\n")
    return report
  }

  const result = await review.round("start")
  expect(result.state).toBe("reported")
  expect(result.completion).toBeNull()
  expect(result.problems).toContain("The review worktree has uncommitted changes")
  expect(existsSync(join(result.workspace!, "uncommitted-auditor-note.txt"))).toBe(true)
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow("No complete Auditor review")
})

test("a cleanup-blocked plan can explicitly land a second review without replacing its first receipt", async () => {
  const { f, plan, first, firstReceipt, receiptsAfterRetry } = await cleanupBlockedLanding()
  expect(first.current().state).toBe("landed")

  const second = await stage(f, plan.id)
  f.auditor.report = (report, input) => ({
    ...report,
    finalCommit: commit(input.directory, "refresh.txt", "Auditor refresh"),
  })
  const reported = await second.round("start")
  expect(reported).toMatchObject({ state: "reported", problems: [] })
  const firstHead = firstReceipt.head
  if (typeof firstHead !== "string") throw new Error("The first landing receipt has no head")
  expect(reported.finalCommit).not.toBe(firstHead)
  const firstReceiptAncestry = Bun.spawnSync(
    ["git", "merge-base", "--is-ancestor", reported.finalCommit!, firstHead],
    { cwd: f.root },
  )
  expect(firstReceiptAncestry.exitCode).toBe(1)
  await expect(
    landWithReview(f, plan.id, plan.artifact!, second.reviewID, "uncontained-cleanup-refresh"),
  ).rejects.toThrow("is not on the target")
  expect(landingReceipts(f, plan.id)).toEqual(receiptsAfterRetry)
  expect(second.current().state).toBe("reported")

  git(f.root, ["merge", "--ff-only", reported.finalCommit!])
  expect(git(f.root, ["merge-base", "--is-ancestor", reported.finalCommit!, "HEAD"])).toBe("")

  const refsBefore = git(f.root, ["for-each-ref", "--format=%(refname) %(objectname)"])
  const requestID = "refresh-cleanup-blocked-landing"
  const result = await landWithReview(f, plan.id, plan.artifact!, second.reviewID, requestID)
  expect(result).toMatchObject({ status: "cleanup-requested" })
  expect(git(f.root, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refsBefore)
  expect(second.current().state).toBe("landed")
  expect(first.current().state).toBe("landed")

  const receipts = landingReceipts(f, plan.id)
  expect(receipts.slice(0, receiptsAfterRetry.length)).toEqual(receiptsAfterRetry)
  expect(receipts).toHaveLength(receiptsAfterRetry.length + 1)
  expect(receipts.at(-1)).toMatchObject({
    integrationReviewID: second.reviewID,
    auditorFinalCommit: reported.finalCommit,
    head: reported.finalCommit,
  })
  expect(receipts.map(({ integrationReviewID }) => integrationReviewID)).toEqual([
    first.reviewID,
    first.reviewID,
    second.reviewID,
  ])
  expect(new IntegrationReviewStore(f.repository).get(first.reviewID)?.id).toBe(first.reviewID)
  expect(new IntegrationReviewStore(f.repository).get(second.reviewID)?.id).toBe(second.reviewID)

  expect(await landWithReview(f, plan.id, plan.artifact!, second.reviewID, requestID)).toEqual(
    result,
  )
  expect(landingReceipts(f, plan.id)).toEqual(receipts)
})

test("explicit review selection follows the current target rather than the previous receipt", async () => {
  const { f, plan, first, receiptsAfterRetry } = await cleanupBlockedLanding()
  expect(receiptsAfterRetry.at(-1)).toMatchObject({
    branch: "main",
    integrationReviewID: first.reviewID,
  })
  const otherBranch = "other-target"
  git(f.root, ["switch", "-c", otherBranch])
  const selected = await stage(f, plan.id, { targetBranch: otherBranch })
  const reported = await selected.round("start")
  expect(reported).toMatchObject({ state: "reported", problems: [] })
  const refsBefore = git(f.root, ["for-each-ref", "--format=%(refname) %(objectname)"])

  await expect(
    landWithReview(
      f,
      plan.id,
      plan.artifact!,
      first.reviewID,
      "wrong-target-cleanup-refresh",
      otherBranch,
    ),
  ).rejects.toThrow("No complete Auditor review")
  expect(landingReceipts(f, plan.id)).toEqual(receiptsAfterRetry)
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(selected.current().state).toBe("reported")

  expect(
    await landWithReview(
      f,
      plan.id,
      plan.artifact!,
      selected.reviewID,
      "current-target-cleanup-refresh",
      otherBranch,
    ),
  ).toMatchObject({ status: "cleanup-requested" })
  const receipts = landingReceipts(f, plan.id)
  expect(receipts.slice(0, -1)).toEqual(receiptsAfterRetry)
  expect(receipts.at(-1)).toMatchObject({
    branch: otherBranch,
    integrationReviewID: selected.reviewID,
    auditorFinalCommit: reported.finalCommit,
  })
  expect(selected.current().state).toBe("landed")
  expect(first.current().state).toBe("landed")
  expect(git(f.root, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refsBefore)
})

for (const invalid of ["incomplete", "mismatched"] as const)
  test(`an explicit ${invalid} review cannot replace a cleanup-blocked landing receipt`, async () => {
    const { f, plan, first, firstReceipt } = await cleanupBlockedLanding()
    expect(first.current().state).toBe("landed")
    const candidate = invalid === "incomplete" ? candidateWithoutReusableReceipts(f) : undefined
    const selected =
      invalid === "mismatched"
        ? await stage(f, plan.id, { taskID: f.tasks[0]!.id })
        : await stage(f, plan.id, candidate ? { candidate } : {})
    if (invalid === "incomplete") {
      f.auditor.report = (report) => ({
        ...report,
        coverage: { selected: [], omitted: [], uncertain: [] },
        checks: [],
      })
    }
    const reported = await selected.round("start")
    expect(reported.state).toBe("reported")
    let expectedFailure = "No complete Auditor review"
    if (invalid === "incomplete") {
      const uncovered = selected.current().checks.filter(({ runtimeReceipt }) => !runtimeReceipt)
      expect(uncovered.length).toBeGreaterThan(0)
      expectedFailure = `Declared checks are not accounted for: ${uncovered.map(({ id }) => id).join(", ")}`
      expect(reported.problems).toContain(expectedFailure)
    } else expect(reported.problems).toEqual([])

    const receiptsBefore = landingReceipts(f, plan.id)
    const refsBefore = git(f.root, ["for-each-ref", "--format=%(refname) %(objectname)"])
    await expect(
      landWithReview(
        f,
        plan.id,
        plan.artifact!,
        selected.reviewID,
        `reject-${invalid}-cleanup-refresh`,
      ),
    ).rejects.toThrow(expectedFailure)
    expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
    expect(selected.current().state).toBe("reported")
    expect(landingReceipts(f, plan.id)).toEqual(receiptsBefore)
    expect(landingReceipts(f, plan.id).at(-1)).toMatchObject({
      integrationReviewID: first.reviewID,
      auditorFinalCommit: firstReceipt.auditorFinalCommit,
    })
    expect(git(f.root, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refsBefore)
  })

test("an incomplete report is kept with its reasons and cannot land", async () => {
  const { f, plan } = await mergedCandidate()
  const candidate = candidateWithoutReusableReceipts(f)
  const review = await stage(f, plan.id, { candidate })
  f.auditor.report = (report) => ({
    ...report,
    coverage: { selected: [], omitted: [], uncertain: [] },
    checks: [],
  })
  const incomplete = await review.round("start")
  expect(incomplete.state).toBe("reported")
  const uncovered = review.current().checks.filter(({ runtimeReceipt }) => !runtimeReceipt)
  expect(uncovered.length).toBeGreaterThan(0)
  const missingChecks = `Declared checks are not accounted for: ${uncovered.map(({ id }) => id).join(", ")}`
  expect(incomplete.problems).toContain(missingChecks)
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow(missingChecks)
  // The Auditor corrects it in the same session; nothing is asked of the Architect.
  const checks = incomplete.checks.map(({ id }) => ({ id, exitCode: 0, evidence: "Passed" }))
  const report = {
    coverage: { selected: checks.map(({ id }) => id) },
    checks,
    finalCommit: incomplete.finalCommit,
  }
  await expect(f.runtime.integrationReviewReport(report, "owner")).rejects.toThrow(
    "No open integration review",
  )
  expect(await f.runtime.integrationReviewReport(report, incomplete.sessionID!)).toMatchObject({
    status: "report-complete",
  })
  expect(await land(f, plan.id, plan.artifact!)).toMatchObject({ status: "cleanup-requested" })
})

test("reuses a same-attempt checked receipt after commit handoff finalization", async () => {
  const { f, plan } = await mergedCandidate({ combinedCheckCommand: "true" })
  const task = f.tasks[0]!
  const attempt = f.store.attempts(plan.id).find((row) => row.task_id === task.id)!
  const candidate = f.store.nodes(plan.id).find((row) => row.task_id === task.id)!.artifact!
  const effect = f.store
    .effects(plan.id)
    .find(
      (row) =>
        row.task_id === task.id && row.attempt_id === attempt.id && row.kind === "verify:content",
    )
  expect(effect?.receipt).toBeTruthy()
  const tree = git(f.root, ["rev-parse", `${candidate}^{tree}`])
  const checked = git(f.root, [
    "commit-tree",
    tree,
    "-p",
    f.base,
    "-m",
    "chore(test): prepare candidate",
  ])
  f.store.atomic((db) => {
    upsertCommitHandoff(db, {
      handoffID: crypto.randomUUID(),
      attemptID: attempt.id,
      assignmentID: attempt.message_id,
      inputID: "integration-review-input",
      sourceHead: f.base,
      selectedCommit: checked,
      checkedCommit: checked,
      finalCommit: candidate,
      commitMessage: "feat: preserve reviewed candidate",
      excludedPaths: [],
      checkedWorkspace: f.root,
      terminalEvent: "JEV_ACCEPTED",
      terminalFeedback: "accepted",
      terminalScore: 1,
    })
    const payload = JSON.parse(effect!.payload) as Record<string, unknown>
    payload.artifact = checked
    const envelope = JSON.parse(effect!.receipt!) as { check: Record<string, unknown> }
    envelope.check.artifact = checked
    db.query("UPDATE runner_effects SET payload=?,receipt=? WHERE id=?").run(
      JSON.stringify(payload),
      JSON.stringify(envelope),
      effect!.id,
    )
  })

  const review = await stage(f, plan.id, { taskID: task.id })
  const check = review.current().checks.find((row) => row.id === `task:${task.id}:content`)
  expect(check?.runtimeReceipt).toMatchObject({ source: "task", runID: effect!.id })
})

test("a lost prompt response is observed by its ID, never sent twice", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  f.auditor.report = () => undefined
  const prompt = f.host.promptIntegrationReview!
  f.host.promptIntegrationReview = async (input) => {
    await prompt(input)
    f.sessions.get(input.sessionID)!.busy = true
    throw new Error("simulated lost prompt response")
  }
  await review.round("start")
  expect(review.current().state).toBe("running")
  f.sessions.get(review.current().sessionID!)!.busy = false
  await f.runtime.stop()
  await advanceIntegrationReviews(reopenRuntime(f))
  expect(review.current()).toMatchObject({
    state: "stopped",
    detail: "The Auditor's turn ended without a report for this round",
  })
  expect(prompts(f)).toHaveLength(1)
})

test("a rejected active Auditor survives a lost interrupt and releases its task on settlement after restart", async () => {
  const { f, plan } = await mergedCandidate()
  const taskID = f.tasks[0]!.id
  const review = await stage(f, plan.id, { taskID })
  f.auditor.report = () => undefined
  const prompt = f.host.promptIntegrationReview!
  f.host.promptIntegrationReview = async (input) => {
    await prompt(input)
    const session = f.sessions.get(input.sessionID)!
    session.busy = true
    session.turn = { inputID: input.id, state: "pending" }
  }
  const round = await review.round("start")
  f.host.interrupt = async () => {
    throw new Error("host offline during interrupt")
  }
  await review.request("reject", "Withdraw this round")
  const assignment = () => f.store.read((db) => taskPhase(db, taskID))
  expect(assignment()).toMatchObject({
    phase: "retiring",
    operation_id: round.id,
    session_id: round.sessionID,
  })
  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  const read = f.host.session
  f.host.session = async (id, options) => {
    if (id === round.sessionID) throw new Error("Host still offline")
    return read(id, options)
  }
  await advanceIntegrationReviews(reopened)
  f.host.session = read
  await advanceIntegrationReviews(reopened)
  expect(assignment()?.phase).toBe("retiring")
  f.completeWorker(round.sessionID!, "interrupted")
  await advanceIntegrationReviews(reopened)
  expect(assignment()).toMatchObject({ phase: "available", operation_id: null, session_id: null })
  expect(prompts(f)).toHaveLength(1)
})

/** A first round whose prompt never reached the Auditor, so its session stays where it was created. */
async function strandedRound() {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  const prompt = f.host.promptIntegrationReview!
  f.host.promptIntegrationReview = async () => {
    throw new Error("simulated refused prompt")
  }
  await review.round("start")
  await advanceIntegrationReviews(f)
  expect(review.current()).toMatchObject({ state: "stopped" })
  f.host.promptIntegrationReview = prompt
  const sessionID = review.current().sessionID!
  return { f, review, sessionID, session: f.sessions.get(sessionID)! }
}

const creations = (f: F) => f.events.filter((event) => event.startsWith("create-auditor:"))

test("a resumed review keeps its Auditor at the inherited location and default effort, moving it before the prompt", async () => {
  const { f, review, sessionID, session } = await strandedRound()
  // Model the retained 0.3.1 child on upgrade.
  session.parentID = "owner"
  session.directory = f.root
  // Native child creation kept the Architect's location and read the omitted effort as default.
  expect(session.directory).toBe(f.root)
  expect(review.current().model?.variant).toBeUndefined()
  expect(session.model?.variant).toBe("default")
  const resumed = await review.round("resume", "Retry the stranded round.")
  expect(resumed).toMatchObject({ sessionID, state: "reported", round: 2 })
  expect(creations(f)).toEqual([`create-auditor:${sessionID}`])
  expect(f.events.filter((event) => event.includes("-auditor:"))).toEqual([
    `create-auditor:${sessionID}`,
    `move-auditor:${sessionID}`,
    `prompt-auditor:${resumed.promptID}`,
  ])
  expect(f.sessions.get(sessionID)!.directory).toBe(resumed.workspace!)
})

test("a resumed review replaces an Auditor with a foreign identity, route or location", async () => {
  const changes: ((session: HostSession) => void)[] = [
    (session) => (session.metadata = { lazersIntegrationReviewID: "other" }),
    (session) => (session.model = { ...session.model!, variant: "high" }),
    (session) => (session.directory = "/foreign"),
  ]
  for (const change of changes) {
    const { f, review, sessionID, session } = await strandedRound()
    change(session)
    const resumed = await review.round("resume", "Retry with a fresh Auditor.")
    expect(resumed.sessionID).not.toBe(sessionID)
    expect(creations(f)).toEqual([
      `create-auditor:${sessionID}`,
      `create-auditor:${resumed.sessionID}`,
    ])
  }
})

test("a round cut short after its worktree or its session continues from what exists", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  const { worktree, createIntegrationReview, session } = f.host
  await review.request("start")
  // The process ends while native creation is in flight: its effect stays intended.
  const created = Promise.withResolvers<void>()
  f.host.worktree = async (input) => {
    await worktree.call(f.host, input)
    created.resolve()
    return new Promise<never>(() => {})
  }
  void advanceIntegrationReviews(f)
  await created.promise
  f.host.worktree = async () => {
    throw new Error("the existing worktree must be adopted")
  }
  // Then again after the session exists and before its prompt.
  f.host.createIntegrationReview = async (input) => {
    await createIntegrationReview!(input)
    f.host.session = async () => {
      throw new Error("host went away")
    }
    throw new Error("host went away")
  }
  await advanceIntegrationReviews(f)
  f.host.session = session
  f.host.createIntegrationReview = async () => {
    throw new Error("the existing session must be used")
  }
  expect(review.current()).toMatchObject({ state: "running", round: 1, promptSent: false })
  await advanceIntegrationReviews(f)
  expect(review.current()).toMatchObject({ state: "reported", problems: [], round: 1 })
  expect(prompts(f)).toHaveLength(1)
  expect((await f.host.worktrees()).filter((path) => path.includes(review.reviewID))).toHaveLength(
    1,
  )
})

test("a failed review worktree stops the review, never the plan", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  const { worktree } = f.host
  f.host.worktree = async () => {
    throw new Error("disk is full")
  }
  await review.request("start")
  await f.runtime.tick()
  expect(review.current()).toMatchObject({
    state: "stopped",
    detail: "Review worktree: disk is full",
  })
  expect(f.store.plan(plan.id)?.state).toBe("accepted")
  expect(
    f.store.effects(plan.id).some(({ state }) => ["intended", "uncertain"].includes(state)),
  ).toBe(false)
  f.host.worktree = worktree
  expect(await review.round("resume", "Space was freed")).toMatchObject({ state: "reported" })
})

test("a task review on a running plan neither holds the plan nor stops its other worker", async () => {
  const f = fixture({ delayed: true, commit: true, independent: true })
  await runPlan(f)
  await f.runtime.tick()
  const [first, second] = f.store.attempts(f.receipt.planID)
  f.completeWorker(first!.session_id)
  await drive(f.runtime, 6)
  expect(f.store.node(f.receipt.planID, first!.task_id)?.state).toBe("accepted")
  expect(f.store.plan(f.receipt.planID)?.state).toBe("running")
  const review = await stage(f, f.receipt.planID, { taskID: first!.task_id })
  await review.request("start")
  await f.runtime.tick()
  expect(review.current().state).toBe("reported")
  expect(f.store.plan(f.receipt.planID)?.state).toBe("running")
  expect(
    f.store.attempts(f.receipt.planID).find(({ id }) => id === second?.id)?.state ?? "running",
  ).toBe("running")
  expect(f.store.read((db) => taskPhase(db, first!.task_id))).toMatchObject({
    phase: "decision",
    operation_id: review.reviewID,
  })
  f.completeWorker(second!.session_id)
  await drive(f.runtime)
  expect(f.store.plan(f.receipt.planID)?.state).toBe("accepted")
  expect(
    f.store.read((db) =>
      db
        .query(
          "SELECT state FROM runner_outbox WHERE plan_id=? AND json_extract(payload,'$.status')='accepted' ORDER BY rowid DESC LIMIT 1",
        )
        .get(f.receipt.planID),
    ),
  ).toEqual({ state: "delivered" })
  expect(f.store.read((db) => taskPhase(db, first!.task_id))).toMatchObject({
    phase: "decision",
    operation_id: review.reviewID,
  })
})

test("a missing session stops the round; resume keeps findings and delivers its instructions", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  f.auditor.report = (report) => ({
    ...report,
    findings: [
      { id: "retained", severity: "medium", summary: "Keep this finding", disposition: "open" },
    ],
  })
  const first = await review.round("start")
  expect(first.problems).toContain("Findings are open: retained")
  f.sessions.delete(first.sessionID!)

  let text = ""
  f.auditor.report = (report, input) => {
    text = input.text
    return report
  }
  const second = await review.round("resume", "Look again at the empty-file branch")
  expect(text).toContain("Look again at the empty-file branch")
  expect(text).toContain("Keep this finding")
  expect(second.sessionID).not.toBe(first.sessionID)
  // Silence about a finding never closes it.
  expect(second.problems).toContain("Findings are open: retained")

  await review.request("reject", "The finding needs a decision")
  f.auditor.report = (report) => ({
    ...report,
    findings: [
      { id: "retained", severity: "medium", summary: "Not a defect", disposition: "withdrawn" },
    ],
  })
  expect(await review.round("resume", "Settle the finding")).toMatchObject({
    state: "reported",
    round: 3,
    problems: [],
    sessionID: second.sessionID,
  })
  const history = new IntegrationReviewStore(f.repository).history(review.current())
  expect(history.items.map(({ event }) => event)).toEqual([
    "staged",
    "started",
    "worktree-ready",
    "reported",
    "resumed",
    "reported",
    "rejected",
    "resumed",
    "reported",
  ])
})

test("fixes stay proven across a rerun-only round, and the fixed commit releases prerequisites", async () => {
  const f = fixture({ delayed: true, commit: true })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  f.completeWorker(f.store.attempts(planID)[0]!.session_id)
  await drive(f.runtime, 6)
  const source = f.store.nodes(planID)[0]!
  expect(source.state).toBe("accepted")
  includeArtifact(f, source.artifact!)
  const review = await stage(f, planID, { taskID: source.task_id })
  f.auditor.report = (report, input) => ({
    ...report,
    findings: [{ id: "fix", severity: "low", summary: "Corrected", disposition: "fixed" }],
    fixes: [
      {
        commit: commit(input.directory, "auditor-fix.txt", "Auditor repair"),
        summary: "Append the correction",
        findingIDs: ["fix"],
        paths: [],
      },
    ],
  })
  const fixed = await review.round("start")
  expect(fixed.problems).toEqual([])
  f.auditor.report = (report) => report
  const rerun = await review.round("resume", "Rerun the checks only")
  expect(rerun.problems).toEqual([])
  expect(rerun.report?.fixes.map(({ commit: id }) => id)).toEqual([fixed.finalCommit!])

  await expect(land(f, planID, source.artifact!, source.task_id)).rejects.toThrow(
    "is not on the target",
  )
  const finalCommit = rerun.finalCommit!
  git(f.root, ["merge", "--ff-only", finalCommit])
  await land(f, planID, source.artifact!, source.task_id)
  expect(f.store.nodes(planID)[0]?.artifact).toBe(source.artifact)
  expect(
    f.store.latestTransition<Record<string, unknown>>(
      planID,
      source.task_id,
      "TASK_INTEGRATION_RECORDED",
    )?.auditorFinalCommit,
  ).toBe(finalCommit)
  await f.runtime.tick()
  const dependent = f.store.attempts(planID).find(({ task_id }) => task_id === f.tasks[1]!.id)
  expect(git(dependent!.workspace, ["merge-base", "--is-ancestor", finalCommit, "HEAD"])).toBe("")
})

test("a superseded review retires while the plan stays accepted and retries a held checkout after restart", async () => {
  let now = Date.now()
  const { f, plan } = await mergedCandidate({ now: () => now })
  const old = await stage(f, plan.id)
  const { workspace } = await old.round("start")
  const original = workspace!
  const draft = join(original, "unfinished.txt")
  writeFileSync(draft, "retain this work")
  const next = await stage(f, plan.id, { candidate: commit(f.root, "next.txt", "Next candidate") })
  await f.runtime.tick()
  expect(existsSync(draft)).toBe(true)
  expect(
    f.store
      .effects(plan.id)
      .find((e) => e.kind === "worktree-remove" && JSON.parse(e.payload).workspace === original)
      ?.receipt,
  ).toContain("dirty")
  rmSync(draft)
  await f.runtime.stop()
  const { runtime } = reopenRuntime(f)
  now += WORKTREE_CLEANUP_FALLBACK_MS + 1
  f.host.observeWorktreeActivity = async () => ({
    state: "unsettled",
    reason: "detached shell running",
  })
  await runtime.tick()
  expect(existsSync(original)).toBe(true)
  expect(
    f.store
      .effects(plan.id)
      .find((e) => e.kind === "worktree-remove" && JSON.parse(e.payload).workspace === original)
      ?.receipt,
  ).toContain("detached shell running")
  f.host.observeWorktreeActivity = async () => ({ state: "settled" })
  now += WORKTREE_CLEANUP_FALLBACK_MS + 1
  await runtime.tick()
  expect(existsSync(original)).toBe(false)
  expect(f.store.plan(plan.id)?.state).toBe("accepted")
  expect(next.current().state).toBe("staged")
})

test("a rejected and a superseded review release their worktrees when another candidate lands", async () => {
  const { f, plan } = await mergedCandidate()
  const rejected = await stage(f, plan.id)
  await rejected.round("start")
  await rejected.request("reject", "Review the next candidate instead")
  const replaced = await stage(f, plan.id, { candidate: commit(f.root, "b.txt", "Next") })
  await replaced.round("start")
  const candidate = commit(f.root, "c.txt", "Last")
  const landed = await stage(f, plan.id, { candidate })
  expect(replaced.current().state).toBe("superseded")
  await expect(replaced.request("resume", "Too late")).rejects.toThrow("available actions: inspect")
  await landed.round("start")
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("integrated")
  expect(await f.host.worktrees()).toEqual([f.root])
})

test("cleanup of a superseded Auditor preserves a newer review's landing decision", async () => {
  let now = Date.now()
  const { f, plan } = await mergedCandidate({ now: () => now })
  const old = await stage(f, plan.id)
  const oldSession = f.sessions.get((await old.round("start")).sessionID!)!
  const landed = await stage(f, plan.id, { candidate: commit(f.root, "second.txt", "Second") })
  const landedSession = f.sessions.get((await landed.round("start")).sessionID!)!
  expect(old.current().state).toBe("superseded")
  oldSession.busy = true
  landedSession.busy = true
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")

  const refresh = await stage(f, plan.id, { candidate: commit(f.root, "refresh.txt", "Refresh") })
  expect((await refresh.round("start")).state).toBe("reported")
  landedSession.busy = false
  now += WORKTREE_CLEANUP_FALLBACK_MS
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(f.store.read((db) => taskPhase(db, f.tasks[0]!.id))).toMatchObject({
    phase: "decision",
    operation_id: refresh.reviewID,
  })
  await landWithReview(f, plan.id, plan.artifact!, refresh.reviewID, "land-refresh")
  expect(landingReceipts(f, plan.id).at(-1)?.integrationReviewID).toBe(refresh.reviewID)
})

test("superseded review activity is preserved as pending cleanup while its unmerged head stays retained", async () => {
  let now = Date.now()
  const { f, plan } = await mergedCandidate({ now: () => now })
  const superseded = await stage(f, plan.id, { candidate: commit(f.root, "b.txt", "Superseded") })
  f.auditor.report = (report, input) => ({
    ...report,
    finalCommit: commit(input.directory, "superseded-fix.txt", "Unmerged superseded fix"),
  })
  const reported = await superseded.round("start")
  const finalCommit = reported.finalCommit
  if (!finalCommit) throw new Error("Superseded review has no final commit")
  const workspace = reported.workspace!
  const auditor = f.sessions.get(reported.sessionID!)!

  const latest = await stage(f, plan.id, { candidate: commit(f.root, "c.txt", "Latest") })
  expect(superseded.current().state).toBe("superseded")
  f.auditor.report = (report) => report
  await latest.round("start")
  expect(existsSync(workspace)).toBe(true)
  auditor.busy = true
  expect(f.sessions.get(reported.sessionID!)?.busy).toBe(true)
  await land(f, plan.id, plan.artifact!)
  const receiptsAtLanding = landingReceipts(f, plan.id)
  await f.runtime.tick()

  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(existsSync(workspace)).toBe(true)
  expect(f.store.plan(plan.id)?.reason).toContain("intentionally preserved")
  expect(f.store.plan(plan.id)?.reason).toContain("cleanup is pending")
  const removal = f.store
    .effects(plan.id)
    .find(
      (effect) =>
        effect.kind === "worktree-remove" && JSON.parse(effect.payload).workspace === workspace,
    )!
  expect(JSON.parse(removal.receipt!)).toMatchObject({
    maintenance: {
      kind: "superseded-review",
      reviewID: superseded.reviewID,
      reviewState: "superseded",
      worktree: "preserved",
      cleanup: "pending",
      retainedHead: {
        head: finalCommit,
        ref: `refs/lazers/integration-reviews/${superseded.reviewID}/${finalCommit}`,
      },
    },
  })
  expect(landingReceipts(f, plan.id)).toEqual(receiptsAtLanding)

  const messages = f.notifications.length
  const architects = [...f.sessions.values()]
    .filter((s) => s.agent === "architect")
    .map((s) => s.id)
  now += 3 * 60 * 60 * 1000
  await f.runtime.tick()
  expect(f.notifications.slice(messages).filter((n) => n.resume)).toEqual([])
  expect([...f.sessions.values()].filter((s) => s.agent === "architect").map((s) => s.id)).toEqual(
    architects,
  )

  auditor.busy = false
  now += WORKTREE_CLEANUP_FALLBACK_MS
  await f.runtime.tick()
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("integrated")
  expect(superseded.current().state).toBe("superseded")
  expect(existsSync(workspace)).toBe(false)
  const completedRemoval = f.store
    .effects(plan.id)
    .find(
      (effect) =>
        effect.kind === "worktree-remove" && JSON.parse(effect.payload).workspace === workspace,
    )!
  expect(JSON.parse(completedRemoval.receipt!)).toMatchObject({
    maintenance: {
      kind: "superseded-review",
      reviewID: superseded.reviewID,
      reviewState: "superseded",
      worktree: "removed",
      cleanup: "complete",
      retainedHead: {
        head: finalCommit,
        ref: `refs/lazers/integration-reviews/${superseded.reviewID}/${finalCommit}`,
      },
    },
  })
  expect(
    git(f.root, [
      "rev-parse",
      `refs/lazers/integration-reviews/${superseded.reviewID}/${finalCommit}`,
    ]),
  ).toBe(finalCommit)
  expect(landingReceipts(f, plan.id)).toEqual(receiptsAtLanding)
  collectGarbage(f)
  expect(resolvable(f, finalCommit)).toBe(true)
})

test("a cancelled plan supersedes its review and removes the worktree", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  await review.round("start")
  f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET state='cancelled' WHERE id=?").run(plan.id),
  )
  await f.runtime.tick()
  expect(review.current()).toMatchObject({ state: "superseded", detail: "Its plan was cancelled" })
  expect((await f.host.worktrees()).some((path) => path.includes(review.reviewID))).toBe(false)
})

test("a replayed request returns the review; another request under its ID is refused", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  const start = { requestID: "once", action: "start", reviewID: review.reviewID }
  await review.control.execute(start)
  expect(await review.control.execute(start)).toMatchObject({ status: "review-running" })
  await expect(
    review.control.execute({ ...start, action: "reject", reason: "Different request" }),
  ).rejects.toThrow("Request identity conflict")
  await advanceIntegrationReviews(f)
  expect(await review.control.execute(start)).toMatchObject({ status: "review-reported" })
  expect(prompts(f)).toHaveLength(1)
})

test("a landing of other attempts than the reviewed ones is refused", async () => {
  const { f, plan } = await mergedCandidate()
  const review = await stage(f, plan.id)
  await review.round("start")
  const [participant] = review.current().participants
  f.store.atomic((db) =>
    db
      .query("UPDATE runner_integration_reviews SET participants_json=? WHERE id=?")
      .run(JSON.stringify([{ ...participant, attemptID: crypto.randomUUID() }]), review.reviewID),
  )
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow(
    "does not hold its accepted artifact",
  )
})

/** A signed fixture commit; inherit identity and dispose its fixture-owned signing key immediately. */
function signedFix(f: F, directory: string, path: string, message: string) {
  // The fixture removes its entire repository on disposal, including this directory if interrupted.
  const temporary = mkdtempSync(join(f.root, ".git", "review-signing-"))
  const key = join(temporary, "key")
  try {
    expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]).exitCode).toBe(
      0,
    )
    writeFileSync(join(directory, path), `${message}\n`)
    git(directory, ["add", path])
    git(directory, [
      "-c",
      "gpg.format=ssh",
      "-c",
      `user.signingkey=${key}`,
      "commit",
      "-S",
      "-m",
      message,
    ])
    const fix = git(directory, ["rev-parse", "HEAD"])
    expect(git(directory, ["cat-file", "commit", fix])).toContain("gpgsig")
    return fix
  } finally {
    rmSync(temporary, { recursive: true, force: true })
    expect(existsSync(temporary)).toBe(false)
  }
}

/** Fixture-only: drop every reflog entry and unreachable object, as an aggressive GC would. */
function collectGarbage(f: F) {
  git(f.root, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"])
  git(f.root, ["gc", "--prune=now", "--quiet"])
}

const resolvable = (f: F, commit: string) =>
  Bun.spawnSync(["git", "cat-file", "-e", `${commit}^{commit}`], { cwd: f.root }).exitCode === 0

test("a rejected and a superseded review's unlanded signed fixes outlive their removed worktrees", async () => {
  const { f, plan } = await mergedCandidate()
  const rejected = await stage(f, plan.id)
  await rejected.round("start")
  const rejectedFix = signedFix(f, rejected.current().workspace!, "fix-a.txt", "Rejected fix")
  await rejected.request("reject", "Review the next candidate instead")
  const replaced = await stage(f, plan.id, { candidate: commit(f.root, "b.txt", "Next") })
  await replaced.round("start")
  const replacedFix = signedFix(f, replaced.current().workspace!, "fix-b.txt", "Replaced fix")
  const landed = await stage(f, plan.id, { candidate: commit(f.root, "c.txt", "Last") })
  expect(replaced.current().state).toBe("superseded")
  await landed.round("start")
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("integrated")
  expect(await f.host.worktrees()).toEqual([f.root])
  for (const [review, fix] of [
    [rejected, rejectedFix],
    [replaced, replacedFix],
  ] as const) {
    const ref = `refs/lazers/integration-reviews/${review.reviewID}/${fix}`
    expect(git(f.root, ["rev-parse", ref])).toBe(fix)
    const removal = f.store
      .effects(plan.id)
      .find(
        (effect) =>
          effect.kind === "worktree-remove" &&
          JSON.parse(effect.payload).workspace === review.current().workspace,
      )!
    expect(removal.receipt).toContain(ref)
    // Retention keeps the commits; it neither accepts nor lands them.
    expect(review.current().state).not.toBe("landed")
    expect(
      Bun.spawnSync(["git", "merge-base", "--is-ancestor", fix, "main"], { cwd: f.root }).exitCode,
    ).toBe(1)
  }
  collectGarbage(f)
  for (const fix of [rejectedFix, replacedFix]) {
    expect(resolvable(f, fix)).toBe(true)
    expect(git(f.root, ["cat-file", "commit", fix])).toContain("gpgsig")
  }
})

test("a cancelled plan keeps its review's unlanded fix and preserves a dirty review worktree", async () => {
  let clock = Date.now()
  const { f, plan } = await mergedCandidate({ now: () => clock })
  const review = await stage(f, plan.id)
  await review.round("start")
  const workspace = review.current().workspace!
  const fix = signedFix(f, workspace, "fix-a.txt", "Unlanded fix")
  writeFileSync(join(workspace, "draft.txt"), "uncommitted\n")
  f.store.atomic((db) =>
    db.query("UPDATE runner_plans SET state='cancelled' WHERE id=?").run(plan.id),
  )
  await f.runtime.tick()
  expect(review.current().state).toBe("superseded")
  // Dirty work is never removed, and nothing is retained until removal is otherwise proven.
  expect(existsSync(workspace)).toBe(true)
  expect(f.store.plan(plan.id)?.reason ?? "").toContain("dirty")
  git(workspace, ["clean", "-fdq"])
  clock += WORKTREE_CLEANUP_FALLBACK_MS
  await f.runtime.tick()
  await f.runtime.tick()
  expect(existsSync(workspace)).toBe(false)
  expect(
    git(f.root, ["rev-parse", `refs/lazers/integration-reviews/${review.reviewID}/${fix}`]),
  ).toBe(fix)
  collectGarbage(f)
  expect(resolvable(f, fix)).toBe(true)
})

test("a review head that cannot be retained keeps its worktree until retention succeeds", async () => {
  let clock = Date.now()
  const { f, plan } = await mergedCandidate({ now: () => clock })
  const rejected = await stage(f, plan.id)
  await rejected.round("start")
  const workspace = rejected.current().workspace!
  const fix = signedFix(f, workspace, "fix-a.txt", "Rejected fix")
  await rejected.request("reject", "Review the next candidate instead")
  const ref = `refs/lazers/integration-reviews/${rejected.reviewID}/${fix}`
  git(f.root, ["update-ref", ref, git(f.root, ["rev-parse", "HEAD"])])
  const landed = await stage(f, plan.id, { candidate: commit(f.root, "c.txt", "Last") })
  await landed.round("start")
  await land(f, plan.id, plan.artifact!)
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(f.store.plan(plan.id)?.reason).toContain("its review head could not be retained")
  expect(existsSync(workspace)).toBe(true)
  git(f.root, ["update-ref", "-d", ref])
  clock += WORKTREE_CLEANUP_FALLBACK_MS
  await f.runtime.tick()
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("integrated")
  expect(existsSync(workspace)).toBe(false)
  expect(git(f.root, ["rev-parse", ref])).toBe(fix)
})

test("audit and retained verification cannot claim the same task in either order", async () => {
  for (const first of ["audit", "verification"] as const) {
    const { f, plan } = await mergedCandidate()
    const task = f.tasks[0]!
    const attempt = f.store.attempts(plan.id)[0]!
    const review = await stage(f, plan.id)
    const verify = () =>
      f.runtime.command(
        {
          requestID: "exclusive-verification",
          planID: plan.id,
          action: "verify-retained",
          projectID: "project",
          planRevision: plan.revision,
          taskID: task.id,
          taskRevision: task.revision,
          attemptID: attempt.id,
          artifact: attempt.artifact!,
          reason: "Check the retained candidate.",
        },
        "owner",
      )
    const phase = () => f.store.read((db) => taskPhase(db, task.id))
    if (first === "audit") {
      await review.request("start")
      const assigned = phase()
      expect(assigned).toMatchObject({
        operation_id: review.reviewID,
        session_id: review.current().sessionID,
      })
      await expect(verify()).rejects.toThrow(/phase/)
      expect(phase()).toEqual(assigned)
    } else {
      await verify()
      const assigned = phase()
      expect(assigned?.phase).toBe("verification")
      await expect(review.request("start")).rejects.toThrow(/verification/)
      expect(review.current().state).toBe("staged")
      expect(phase()).toEqual(assigned)
    }
  }
})

test("an upgrade preserves a live Auditor's report while an older verification drains", async () => {
  const { f, plan } = await mergedCandidate()
  const task = f.tasks[0]!
  const attempt = f.store.attempts(plan.id)[0]!
  const review = await stage(f, plan.id)
  f.auditor.report = () => undefined
  const round = await review.round("start")
  const auditor = f.sessions.get(round.sessionID!)!
  auditor.busy = true
  // Reproduce the 0.3.1 working set, which could admit both operations independently.
  f.store.atomic((db) => db.query("DELETE FROM runner_task_phases WHERE task_id=?").run(task.id))
  const tick = spyOn(f.runtime, "tick").mockResolvedValue(undefined)
  try {
    await f.runtime.command(
      {
        requestID: "legacy-verification",
        planID: plan.id,
        action: "verify-retained",
        projectID: "project",
        planRevision: plan.revision,
        taskID: task.id,
        taskRevision: task.revision,
        attemptID: attempt.id,
        artifact: attempt.artifact!,
        reason: "Verify retained changes.",
      },
      "owner",
    )
  } finally {
    tick.mockRestore()
  }
  f.store.atomic((db) => {
    db.exec("DROP TABLE runner_task_phases")
    installTaskPhases(db)
  })
  const phase = () => f.store.read((db) => taskPhase(db, task.id))
  expect(phase()?.phase).toBe("verification")
  const checks = round.checks.map(({ id }) => ({ id, exitCode: 0, evidence: "Passed" }))
  await f.runtime.integrationReviewReport(
    {
      findings: [],
      fixes: [],
      coverage: { selected: checks.map((c) => c.id), omitted: [], uncertain: [] },
      checks,
      finalCommit: plan.artifact,
      concerns: [],
    },
    auditor.id,
  )
  await advanceIntegrationReviews(f)
  expect(phase()?.phase).toBe("verification")
  expect(review.current().state).toBe("reported")
  f.store.atomic((db) => {
    const operation = retainedVerification(db, phase()!.operation_id!)!
    saveRetainedVerification(db, { ...operation, state: "cancelled" })
  })
  await advanceIntegrationReviews(f)
  expect(phase()).toMatchObject({ phase: "settling", session_id: auditor.id })
  await expect(land(f, plan.id, plan.artifact!)).rejects.toThrow("settle")
  auditor.busy = false
  await advanceIntegrationReviews(f)
  expect(phase()).toMatchObject({ phase: "decision", session_id: round.architectSessionID })
  expect(prompts(f)).toHaveLength(1)
})

test("retained checks keep the settled review and its pending decision through completion", async () => {
  const { f, plan } = await mergedCandidate()
  const task = f.tasks[0]!
  const attempt = f.store.attempts(plan.id)[0]!
  const review = await stage(f, plan.id)
  await review.round("start")
  const phase = () => f.store.read((db) => taskPhase(db, task.id))
  expect(phase()).toMatchObject({ phase: "decision", operation_id: review.reviewID })
  await f.runtime.command(
    {
      requestID: "verify-reviewed",
      action: "verify-retained",
      planID: plan.id,
      planRevision: plan.revision,
      projectID: "project",
      taskID: task.id,
      taskRevision: task.revision,
      attemptID: attempt.id,
      artifact: attempt.artifact!,
      reason: "Verify the reviewed candidate.",
    },
    "owner",
  )
  expect(phase()?.phase).toBe("verification")
  await drive(f.runtime, 16)
  expect(phase()).toMatchObject({
    phase: "decision",
    operation_id: review.reviewID,
    session_id: "owner",
  })
  expect(f.notifications.some((n) => n.text.includes(review.reviewID) && n.resume)).toBe(true)
  await expect(land(f, plan.id, plan.artifact!)).resolves.toBeDefined()
  expect(prompts(f)).toHaveLength(1)
})

test.each(["reported", "stopped"])(
  "a %s decision rebinds to the current plan owner when its Architect has been archived",
  async (state) => {
    const { f, plan } = await mergedCandidate()
    const review = await stage(f, plan.id)
    if (state === "stopped") f.auditor.report = () => undefined
    await review.round("start")
    await advanceIntegrationReviews(f)
    expect(review.current().state).toBe(state)
    const original = f.sessions.get("owner")!
    f.sessions.set("successor", { ...original, id: "successor", messages: [] })
    f.sessions.set("unrelated", { ...original, id: "unrelated", messages: [] })
    original.archived = true
    f.store.atomic((db) =>
      db.query("UPDATE runner_plans SET owner='successor' WHERE id=?").run(plan.id),
    )
    await f.runtime.tick()
    await f.runtime.tick()
    expect(f.store.read((db) => taskPhase(db, f.tasks[0]!.id))).toMatchObject({
      session_id: "successor",
      operation_id: review.reviewID,
    })
    expect(
      f.notifications
        .filter((n) => n.resume && n.text.includes(review.reviewID))
        .map((n) => n.sessionID),
    ).toEqual(["successor"])
  },
)

test("retained verification takes only its quiet source attempt and restores it on failure, including on upgrade", async () => {
  const { f, plan } = await mergedCandidate()
  // Stop between command admission and its scheduler pass to exercise migration.
  f.runtime.tick = async () => {}
  const task = f.tasks[0]!
  const attempt = f.store.attempts(plan.id)[0]!
  const worker = f.sessions.get(attempt.session_id)!
  const phase = () => f.store.read((db) => taskPhase(db, task.id))
  // Durable working set of an evidence-blocked task. Its own attempt remains verifying.
  f.store.atomic((db) => {
    db.query(
      "UPDATE runner_plans SET state='blocked',reason='Required evidence missing: output' WHERE id=?",
    ).run(plan.id)
    db.query("UPDATE runner_nodes SET state='verifying' WHERE task_id=? AND plan_id=?").run(
      task.id,
      plan.id,
    )
    db.query("UPDATE runner_attempts SET state='verifying' WHERE id=?").run(attempt.id)
  })
  const verify = (requestID: string) =>
    f.runtime.command(
      {
        requestID,
        action: "verify-retained",
        planID: plan.id,
        planRevision: plan.revision,
        projectID: "project",
        taskID: task.id,
        taskRevision: task.revision,
        attemptID: attempt.id,
        artifact: attempt.artifact!,
        reason: "Check the original worker's retained candidate.",
      },
      "owner",
    )
  expect(phase()).toMatchObject({ phase: "checks", operation_id: attempt.id })
  worker.busy = true
  await expect(verify("busy-source")).rejects.toThrow("original worker")
  worker.busy = false
  await verify("quiet-source")
  const check = phase()
  expect(check?.phase).toBe("verification")
  f.store.atomic((db) => {
    // Generation 27 has the attempt and the active verification, but no assignment.
    db.exec("DELETE FROM runner_task_phase_returns; DROP TABLE runner_task_phases")
    installTaskPhases(db)
  })
  expect(phase()).toEqual(check)
  f.store.atomic((db) =>
    db
      .query(
        "UPDATE runner_retained_verifications SET state=lz_runner_transition('retained',state,'failed') WHERE id=?",
      )
      .run(check!.operation_id),
  )
  expect(phase()).toMatchObject({
    phase: "checks",
    operation_id: attempt.id,
    session_id: attempt.session_id,
  })
})

test("Architect requests changes after review and the same task returns to its worker", async () => {
  const { f, plan } = await acceptedCandidate()
  const task = f.tasks.at(-1)!
  const original = f.store.attempts(plan.id).find((a) => a.task_id === task.id)!
  const audit = await stage(f, plan.id)
  await audit.round("start")
  await advanceIntegrationReviews(f)
  expect(audit.current().state).toBe("reported")
  const command = {
    action: "request-changes",
    requestID: "return-reviewed-work",
    planID: plan.id,
    taskID: task.id,
    reason: "Include the missing integration detail.",
  }
  const response = await f.runtime.command(command, "owner")
  expect(response).toMatchObject({
    status: "changes-requested",
    attemptID: original.id,
    sessionID: original.session_id,
  })
  expect(await f.runtime.command(command, "owner")).toEqual(response)
  expect(audit.current().state).toBe("superseded")
  await f.runtime.tick()
  const current = f.store.attempt(original.id)!
  expect(current.session_id).toBe(original.session_id)
  expect(current.workspace).toBe(original.workspace)
  expect(current.message_id).not.toBe(original.message_id)
  expect(
    f.sessions.get(current.session_id)?.messages.find((m) => m.id === current.message_id)?.text,
  ).toContain(command.reason)
})

test("review feedback retains the task workspace when its native worker session is gone", async () => {
  const { f, plan } = await acceptedCandidate()
  const task = f.tasks.at(-1)!
  const original = f.store.attempts(plan.id).find((a) => a.task_id === task.id)!
  f.sessions.delete(original.session_id)
  const command = {
    action: "request-changes",
    requestID: "replace-missing-worker",
    planID: plan.id,
    taskID: task.id,
    reason: "Include the missing detail.",
  }
  await f.runtime.command(command, "owner")
  await f.runtime.tick()
  const rebound = f.store.attempt(original.id)!
  expect(rebound.session_id).not.toBe(original.session_id)
  expect(rebound.workspace).toBe(original.workspace)
  expect(
    f.sessions
      .get(rebound.session_id)
      ?.messages.filter((m) => m.id === rebound.message_id)
      .map((m) => m.text),
  ).toEqual([expect.stringContaining(command.reason)])
})
