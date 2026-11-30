import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { IntegrationReviewStore } from "./store.ts"
import { inspectPlan } from "../inspection.ts"
import { getTaskDetail } from "../../tasks/stream-query.ts"
import { inspectTrajectory } from "../../trajectory/read.ts"
import {
  drive,
  fixture,
  includeArtifact,
  registeredIntegrationReview,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../runtime.fixture.ts"
import { git } from "../artifacts.ts"

useRuntimeFixtureCleanup()

async function acceptedCandidate(options: { now?: () => number } = {}) {
  const f = fixture({
    ...options,
    commit: true,
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await runPlan(f)
  await drive(f.runtime)
  const plan = f.store.plan(f.receipt.planID)!
  expect(plan.state).toBe("accepted")
  git(f.root, ["merge", "--ff-only", plan.artifact!])
  return { f, plan }
}

function integrationCommand(planID: string, artifact: string, requestID: string) {
  return {
    requestID,
    planID,
    action: "integrated" as const,
    artifact,
    targetBranch: "main",
    reason: "Architect lands the exact accepted candidate after Auditor review.",
  }
}

async function stagePlan(
  f: ReturnType<typeof fixture>,
  planID: string,
  requestPrefix: string,
  taskID?: string,
) {
  const plan = f.store.plan(planID)!
  const artifact = taskID
    ? f.store.nodes(planID).find((node) => node.task_id === taskID)!.artifact!
    : plan.artifact!
  const expectedTargetHead = git(f.root, ["rev-parse", "--verify", "main^{commit}"])
  const control = await registeredIntegrationReview(f.runtime)
  const staged = (await control.execute({
    requestID: `${requestPrefix}-stage`,
    action: "stage",
    planID,
    ...(taskID ? { taskID } : {}),
    artifact,
    targetBranch: "main",
    expectedTargetHead,
    reason: "Stage the accepted candidate and its exact participant lineage for review.",
  })) as { review: { id: string; state: string } }
  return { control, artifact, expectedTargetHead, reviewID: staged.review.id }
}

test("task integration rejects an unreviewed candidate and records the reviewed one", async () => {
  const { f, plan } = await acceptedCandidate()
  const node = f.store.nodes(plan.id)[0]!

  await expect(
    f.runtime.command(
      {
        requestID: "unreviewed-plan-landing",
        planID: plan.id,
        action: "integrated",
        artifact: plan.artifact!,
        targetBranch: "main",
        reason: "Attempt to bypass the registered review.",
      },
      "owner",
    ),
  ).rejects.toThrow("No complete accepted Auditor review")

  await expect(
    f.runtime.command(
      {
        ...integrationCommand(plan.id, node.artifact!, "unreviewed-task-landing"),
        taskID: node.task_id,
      },
      "owner",
    ),
  ).rejects.toThrow("No complete accepted Auditor review")

  const taskReview = await stagePlan(f, plan.id, "task-positive", node.task_id)
  const taskStarted = (await taskReview.control.execute({
    requestID: "task-positive-start",
    action: "start",
    reviewID: taskReview.reviewID,
  })) as { review: { state: string } }
  expect(taskStarted.review.state).toBe("report-ready")
  await taskReview.control.execute({
    requestID: "task-positive-finalize",
    action: "finalize",
    reviewID: taskReview.reviewID,
    expectedTargetHead: taskReview.expectedTargetHead,
    reason: "The selected task source passed its declared behavior review.",
  })
  const landedTask = await f.runtime.command(
    {
      ...integrationCommand(plan.id, node.artifact!, "task-positive-land"),
      taskID: node.task_id,
    },
    "owner",
  )
  expect(landedTask).toMatchObject({ status: "task-integration-recorded" })
  expect(new IntegrationReviewStore(f.repository).get(taskReview.reviewID)?.state).toBe("landed")
  await expect(
    f.runtime.command(
      integrationCommand(plan.id, plan.artifact!, "plan-still-requires-review"),
      "owner",
    ),
  ).rejects.toThrow("No complete accepted Auditor review")
})

test("the registered control stages, reviews, finalizes and lands the plan before cleanup", async () => {
  let now = Date.now()
  const { f, plan } = await acceptedCandidate({ now: () => now })
  const { control, expectedTargetHead, reviewID } = await stagePlan(f, plan.id, "positive")

  const started = (await control.execute({
    requestID: "positive-start",
    action: "start",
    reviewID,
  })) as { review: { state: string; report: { checks: Array<{ result: string }> } } }
  expect(started.review.state).toBe("report-ready")
  expect(started.review.report.checks.length).toBeGreaterThan(1)
  expect(started.review.report.checks.every(({ result }) => result === "passed")).toBe(true)

  const finalized = (await control.execute({
    requestID: "positive-finalize",
    action: "finalize",
    reviewID,
    expectedTargetHead,
    reason: "The complete report covers each participant and the combined candidate.",
  })) as { review: { state: string; finalCommit: string } }
  expect(finalized.review.state).toBe("accepted")
  expect(finalized.review.finalCommit).toBe(expectedTargetHead)
  const planInspection = inspectPlan(f.store, { planID: plan.id, full: true }) as {
    integrationReviews: Array<{
      phase: string
      identity: {
        planID: string
        scope: string
        taskIDs: string[]
        artifact: string
        targetBranch: string
        reviewedHead: string
      }
      session: { id: string | null; model: unknown; round: number }
      findings: unknown[]
      fixes: unknown[]
      actions: string[]
      checks: unknown[]
      checkResults: unknown[]
      finalCommit: string | null
      concerns: string[]
    }>
  }
  expect(planInspection.integrationReviews[0]).toMatchObject({
    phase: "accepted",
    identity: {
      planID: plan.id,
      scope: "plan",
      taskIDs: [f.tasks[0]!.id],
      artifact: plan.artifact,
      targetBranch: "main",
      reviewedHead: expectedTargetHead,
    },
    session: { id: expect.any(String), model: expect.any(Object), round: 1 },
    findings: [],
    fixes: [],
    actions: ["inspect", "reconcile"],
    checkResults: expect.any(Array),
    finalCommit: expectedTargetHead,
    concerns: [],
  })
  expect(planInspection.integrationReviews[0]?.checks.length).toBeGreaterThan(0)
  const taskDetail = await getTaskDetail(f.repository, { taskID: f.tasks[0]!.id })
  expect(taskDetail).toMatchObject({
    status: "found",
    integrationReviews: [
      expect.objectContaining({
        phase: "accepted",
        findings: [],
        fixes: [],
        checks: expect.any(Array),
        checkResults: expect.any(Array),
        finalCommit: expectedTargetHead,
        concerns: [],
        actions: ["inspect", "reconcile"],
      }),
    ],
  })

  const review = new IntegrationReviewStore(f.repository).get(reviewID)!
  const reviewWorkspace = review.workspace!
  const auditor = f.sessions.get(review.sessionID!)!
  auditor.busy = true
  await f.runtime.command(integrationCommand(plan.id, plan.artifact!, "positive-land"), "owner")
  expect(new IntegrationReviewStore(f.repository).get(reviewID)?.state).toBe("landed")
  let loseRetirementResponse = true
  const retirementCalls: string[] = []
  f.host.retireWorktreeLocation = async (workspace) => {
    retirementCalls.push(workspace)
    if (workspace === reviewWorkspace && loseRetirementResponse) {
      loseRetirementResponse = false
      throw new Error("simulated lost native location-retirement response")
    }
    return "not-loaded"
  }
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(existsSync(reviewWorkspace)).toBe(true)
  expect(await f.host.worktrees()).toContain(reviewWorkspace)
  expect(retirementCalls).not.toContain(reviewWorkspace)

  auditor.busy = false
  auditor.observationUnstable = true
  now += 5_001
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(existsSync(reviewWorkspace)).toBe(true)
  auditor.observationUnstable = false
  now += 5_001
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(existsSync(reviewWorkspace)).toBe(false)
  expect(await f.host.worktrees()).not.toContain(reviewWorkspace)
  expect(retirementCalls.filter((workspace) => workspace === reviewWorkspace)).toEqual([
    reviewWorkspace,
  ])

  let retirementOutcome: "unavailable" | "not-loaded" = "unavailable"
  f.host.retireWorktreeLocation = async (workspace) => {
    retirementCalls.push(workspace)
    return workspace === reviewWorkspace ? retirementOutcome : "not-loaded"
  }
  now += 60_001
  await f.runtime.tick()
  expect(f.store.plan(plan.id)?.state).toBe("cleanup-blocked")
  expect(retirementCalls.filter((workspace) => workspace === reviewWorkspace)).toEqual([
    reviewWorkspace,
    reviewWorkspace,
  ])
  retirementOutcome = "not-loaded"
  now += 60_001
  await f.runtime.tick()

  const trajectory = await inspectTrajectory(
    f.store,
    { session: async () => null },
    f.runtime.projectID,
    { taskID: f.tasks[0]!.id, limit: 20 },
    new Uint8Array([1]),
  )
  expect(trajectory.plans[0]?.integrationReviews).toEqual([
    expect.objectContaining({
      phase: "landed",
      identity: expect.objectContaining({ targetBranch: "main" }),
      session: expect.objectContaining({ id: expect.any(String), model: expect.any(Object) }),
      findings: [],
      fixes: [],
      checks: expect.any(Array),
      checkResults: expect.any(Array),
      finalCommit: expectedTargetHead,
      concerns: [],
      actions: ["inspect"],
    }),
  ])
  expect(f.store.plan(plan.id)?.state).toBe("integrated")
  expect(await f.host.worktrees()).toEqual([f.root])
})

test("an incomplete report remains repair-needed and cannot be finalized", async () => {
  const { f, plan } = await acceptedCandidate()
  const { control, expectedTargetHead, reviewID } = await stagePlan(f, plan.id, "partial")
  const prompt = f.host.promptIntegrationReview!
  f.host.promptIntegrationReview = async (input) => {
    await prompt(input)
    const session = f.sessions.get(input.sessionID)!
    const final = session.messages.at(-1)!
    const report = JSON.parse(final.text) as {
      coverage: { selected: string[] }
      checks: unknown[]
    }
    report.coverage.selected = []
    report.checks = []
    final.text = JSON.stringify(report)
  }

  const result = (await control.execute({
    requestID: "partial-start",
    action: "start",
    reviewID,
  })) as { review: { state: string; reason: string | null } }
  expect(result.review.state).toBe("repair-needed")
  expect(result.review.reason).toContain("account for every declared")
  await expect(
    control.execute({
      requestID: "partial-finalize",
      action: "finalize",
      reviewID,
      expectedTargetHead,
      reason: "This incomplete report must not release integration.",
    }),
  ).rejects.toThrow("Only a complete, clean Auditor report")
})

test("an uncertain prompt resumes the exact completed Auditor session without duplication", async () => {
  const { f, plan } = await acceptedCandidate()
  const { control, reviewID } = await stagePlan(f, plan.id, "uncertain")
  const prompt = f.host.promptIntegrationReview!
  let loseResponse = true
  f.host.promptIntegrationReview = async (input) => {
    await prompt(input)
    if (loseResponse) {
      loseResponse = false
      throw new Error("simulated lost prompt response")
    }
  }
  await expect(
    control.execute({ requestID: "uncertain-start", action: "start", reviewID }),
  ).rejects.toThrow("explicitly resume")
  const uncertain = new IntegrationReviewStore(f.repository).get(reviewID)!
  expect(uncertain.state).toBe("uncertain")
  const sessionID = uncertain.sessionID

  const resumed = (await control.execute({
    requestID: "uncertain-resume",
    action: "resume",
    reviewID,
    reason: "Reconcile the exact recorded Auditor prompt response.",
  })) as { review: { state: string; sessionID: string | null } }
  expect(resumed.review.state).toBe("report-ready")
  expect(resumed.review.sessionID).toBe(sessionID)
  expect(f.events.filter((event) => event.startsWith("prompt-auditor:"))).toHaveLength(1)
})

test("missing Auditor sessions retain report history, and rejection resumes by Architect action", async () => {
  const { f, plan } = await acceptedCandidate()
  const { control, reviewID } = await stagePlan(f, plan.id, "recover")
  const prompt = f.host.promptIntegrationReview!
  let promptCount = 0
  let replacementPrompt = ""
  f.host.promptIntegrationReview = async (input) => {
    await prompt(input)
    promptCount++
    const session = f.sessions.get(input.sessionID)!
    const final = session.messages.at(-1)!
    if (promptCount === 1) {
      const report = JSON.parse(final.text) as { findings: unknown[]; coverage: unknown }
      report.findings = [
        {
          id: "retained-finding",
          severity: "medium",
          summary: "Retain this finding while the native Auditor session is missing.",
          disposition: "open",
        },
      ]
      final.text = JSON.stringify(report)
    } else if (promptCount === 2) replacementPrompt = input.text
  }

  const first = (await control.execute({
    requestID: "recover-first-round",
    action: "start",
    reviewID,
  })) as { review: { state: string; sessionID: string | null } }
  expect(first.review.state).toBe("repair-needed")
  const missingSessionID = first.review.sessionID!
  f.sessions.delete(missingSessionID)

  const resumed = (await control.execute({
    requestID: "recover-replacement-round",
    action: "resume",
    reviewID,
    reason: "Preserve the prior finding and seed a replacement Auditor session.",
  })) as { review: { state: string; sessionID: string | null; report: { findings: unknown[] } } }
  expect(resumed.review.state).toBe("report-ready")
  expect(resumed.review.sessionID).not.toBe(missingSessionID)
  expect(replacementPrompt).toContain("retained-finding")
  expect(
    new IntegrationReviewStore(f.repository)
      .history(reviewID)
      .items.some(
        ({ event, payload }) =>
          event === "repair-needed" && JSON.stringify(payload).includes("retained-finding"),
      ),
  ).toBe(true)

  await control.execute({
    requestID: "recover-reject",
    action: "reject",
    reviewID,
    reason: "The current report needs a new review round after Architect repair.",
  })
  const afterRejection = (await control.execute({
    requestID: "recover-after-rejection",
    action: "resume",
    reviewID,
    reason: "Resume the retained review after the Architect's repair decision.",
  })) as { review: { state: string; round: number } }
  expect(afterRejection.review.state).toBe("report-ready")
  expect(afterRejection.review.round).toBe(3)
  expect(promptCount).toBe(3)
})

test("a fixed final commit, not the original artifact, releases task prerequisites", async () => {
  const f = fixture({ delayed: true, commit: true })
  await runPlan(f)
  await f.runtime.tick()
  const planID = f.receipt.planID
  const worker = f.store.attempts(planID)[0]!
  f.completeWorker(worker.session_id)
  await drive(f.runtime, 6)
  const prerequisite = f.store.nodes(planID)[0]!
  expect(f.store.nodes(planID)[0]?.state).toBe("accepted")
  expect(f.store.nodes(planID)[1]?.state).not.toBe("accepted")

  const originalArtifact = prerequisite.artifact!
  includeArtifact(f, originalArtifact)
  const staged = await stagePlan(f, planID, "fixed-lineage", prerequisite.task_id)
  const prompt = f.host.promptIntegrationReview!
  f.host.promptIntegrationReview = async (input) => {
    const path = join(input.directory, "auditor-fix.txt")
    writeFileSync(path, "fixed\n")
    git(input.directory, ["add", "auditor-fix.txt"])
    git(input.directory, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Auditor repair",
    ])
    await prompt(input)
    const session = f.sessions.get(input.sessionID)!
    const final = session.messages.at(-1)!
    const report = JSON.parse(final.text) as {
      findings: unknown[]
      fixes: unknown[]
      finalCommit: string
    }
    report.findings = [
      {
        id: "auditor-fix",
        severity: "low",
        summary: "Add the review correction without replacing the accepted task artifact.",
        path: "auditor-fix.txt",
        disposition: "fixed",
      },
    ]
    report.fixes = [
      {
        commit: git(input.directory, ["rev-parse", "--verify", "HEAD"]),
        summary: "Append the Auditor correction.",
        findingIDs: ["auditor-fix"],
        paths: ["auditor-fix.txt"],
      },
    ]
    final.text = JSON.stringify(report)
  }
  const started = (await staged.control.execute({
    requestID: "fixed-lineage-start",
    action: "start",
    reviewID: staged.reviewID,
  })) as { review: { state: string; finalCommit: string | null; report: unknown } }
  expect(started.review.state).toBe("report-ready")
  expect(started.review.finalCommit).not.toBe(originalArtifact)

  await expect(
    staged.control.execute({
      requestID: "fixed-lineage-premature-finalize",
      action: "finalize",
      reviewID: staged.reviewID,
      expectedTargetHead: staged.expectedTargetHead,
      reason: "Do not accept the correction until its final commit is on target.",
    }),
  ).rejects.toThrow("not landed on the selected target branch")

  const finalCommit = started.review.finalCommit!
  git(f.root, ["merge", "--ff-only", finalCommit])
  await staged.control.execute({
    requestID: "fixed-lineage-finalize",
    action: "finalize",
    reviewID: staged.reviewID,
    expectedTargetHead: finalCommit,
    reason: "The corrected path is reviewed and explicitly approved for the task scope.",
  })
  const landed = await f.runtime.command(
    {
      ...integrationCommand(planID, originalArtifact, "fixed-lineage-land"),
      taskID: prerequisite.task_id,
    },
    "owner",
  )
  expect(landed).toMatchObject({ status: "task-integration-recorded" })
  expect(f.store.nodes(planID)[0]?.artifact).toBe(originalArtifact)
  expect(
    f.store.latestTransition<Record<string, unknown>>(
      planID,
      prerequisite.task_id,
      "TASK_INTEGRATION_RECORDED",
    )?.auditorFinalCommit,
  ).toBe(finalCommit)

  git(f.root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "Advance corrected integration baseline",
  ])
  const baseline = git(f.root, ["rev-parse", "HEAD"])
  await f.runtime.tick()
  const dependent = f.store.attempts(planID).find((attempt) => attempt.task_id === f.tasks[1]!.id)
  expect(dependent?.base_commit).toBe(baseline)
  expect(git(dependent!.workspace, ["merge-base", "--is-ancestor", finalCommit, "HEAD"])).toBe("")
})
