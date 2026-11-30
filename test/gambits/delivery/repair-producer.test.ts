import { expect, test } from "bun:test"
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import { TaskRuntime } from "../../../src/runner/runtime.ts"
import { git } from "../../../src/runner/artifacts.ts"
import { ProjectIndex } from "../../../src/context/index.ts"
import { registerProject } from "../../../src/project-key.ts"
import { prepareRepairGambits } from "../../../src/gambits/delivery/repair.ts"
import { deliveryPage } from "../../../src/gambits/delivery/records.ts"
import { deliveryEvidence } from "../../../src/gambits/delivery/evidence.ts"
import {
  fixture as runnerFixture,
  runPlan,
  drive,
  useRuntimeFixtureCleanup,
} from "../../../src/runner/runtime.fixture.ts"
import { writeSignalProject, seedGambits } from "./fixture.ts"

useRuntimeFixtureCleanup()

test("ordinary runner failure/repair producer appends guidance to its existing authorized prompt and keeps actual failing output", async () => {
  const f = runnerFixture({
    shared: true,
    repair: true,
    fallowReview: "off",
    taskFiles: [
      { name: "a", path: "a.txt", scope: ["a.txt", "src/**", "package.json", "bun.lock"] },
    ],
    checkCommand: "echo 'Signal owner disposed unexpectedly' >&2; exit 1",
  })
  await f.runtime.stop()
  writeSignalProject(f.root)
  git(f.root, ["add", "package.json", "bun.lock", "src/main.ts"])
  const projectKey = (
    await registerProject(f.repository, { directory: f.root, opencodeProjectID: "project" })
  ).key
  const { gambits } = await seedGambits(f.root, f.repository, projectKey)
  gambits.setSettings(projectKey, { initializedAt: Date.now() })
  const index = new ProjectIndex(f.root, join(f.root, "cache"), f.repository, async () => true)
  const prompts: Array<Parameters<typeof f.host.prompt>[0]> = []
  // This transport accepts optional advice; the shared legacy fixture asserts a 1200-character
  // startup-only prompt. Keep the actual runner/verification producers, not that old size oracle.
  f.host.prompt = async (input) => {
    prompts.push(input)
    const session = f.sessions.get(input.sessionID)!
    session.messages.push({ id: input.id, text: input.text })
    session.turn = { inputID: input.id, state: "completed" }
    session.pendingInput = false
    session.pendingPermissions = 0
    session.pendingForms = 0
    writeFileSync(join(input.directory, "a.txt"), "a")
    git(input.directory, ["add", "a.txt"])
    if (git(input.directory, ["diff", "--cached", "--name-only"]))
      git(input.directory, ["commit", "-m", "test: write fixture artifact"])
    f.completeWorker(input.sessionID)
  }
  f.runtime = new TaskRuntime(f.store, f.host, "project", undefined, {
    fallowReview: "off",
    gambitRepairGuidance: (attempt, correction, evidence) =>
      prepareRepairGambits(f.repository, index, attempt, correction, evidence),
  })
  try {
    await runPlan(f)
    await drive(f.runtime, 20)
    const repair = prompts.find((input) => input.text.includes("Applicable Gambit"))
    expect(repair).toBeDefined()
    expect(repair!.text).toContain("Signal owner disposed unexpectedly")
    const receipts = deliveryPage(f.repository, projectKey)
    expect(receipts).toHaveLength(1)
    const receipt = receipts[0]!.receipt
    expect(receipt).toMatchObject({
      messageID: repair!.id,
      attemptID: repair!.attemptID,
      carrier: "repair-prompt",
      arm: "rescue",
    })
    expect(prompts).toHaveLength(2)
    expect(receipt.sourceEvidenceIDs.length).toBeGreaterThan(0)
    const evidence = deliveryEvidence(f.repository, receipt)
    expect(evidence.exposure).toBe("native-prompt-acknowledged; model consumption unproven")
    expect(evidence.checks.some((check) => check.targetFailure === "observed")).toBe(true)
  } finally {
    await f.runtime.stop()
    index.close()
  }
})

test("retained repair carries known-failure advice without replacing its session, attempt, route or original input history", async () => {
  const f = runnerFixture({
    startOnly: true,
    fallowReview: "off",
    taskFiles: [{ name: "a", path: "a.txt", scope: ["a.txt", "src/**"] }],
  })
  await f.runtime.stop()
  writeSignalProject(f.root)
  git(f.root, ["add", "package.json", "bun.lock", "src/main.ts"])
  git(f.root, ["commit", "-m", "test: seed package use"])
  f.receipt = f.store.submit(
    { ...f.input, baseCommit: git(f.root, ["rev-parse", "HEAD"]) },
    "owner",
  )
  const key = (
    await registerProject(f.repository, { directory: f.root, opencodeProjectID: "project" })
  ).key
  const { gambits } = await seedGambits(f.root, f.repository, key)
  gambits.setSettings(key, { initializedAt: Date.now() })
  const indexes = new Map<string, ProjectIndex>()
  const indexFor = (root: string) => {
    const existing = indexes.get(root)
    if (existing) return existing
    const index = new ProjectIndex(
      root,
      join(f.root, "data", "cache"),
      f.repository,
      async () => true,
    )
    indexes.set(root, index)
    return index
  }
  const prompts: Array<Parameters<typeof f.host.prompt>[0]> = []
  f.host.prompt = async (input) => {
    prompts.push(input)
    const session = f.sessions.get(input.sessionID)!
    session.messages.push({ id: input.id, text: input.text })
    session.turn = { inputID: input.id, state: "completed" }
    session.pendingInput = false
    session.pendingPermissions = 0
    session.pendingForms = 0
    writeFileSync(join(input.directory, "a.txt"), "a")
    f.completeWorker(input.sessionID)
  }
  f.runtime = new TaskRuntime(f.store, f.host, "project", undefined, {
    fallowReview: "off",
    gambitRepairGuidance: (attempt, correction, evidence) =>
      prepareRepairGambits(
        f.repository,
        indexFor(attempt.workspace),
        attempt,
        correction,
        evidence,
      ),
  })
  try {
    await runPlan(f)
    await drive(f.runtime, 20)
    const original = f.store.attempts(f.receipt.planID)[0]!
    expect(original.state).toBe("accepted")
    const command = {
      requestID: "retained",
      planID: f.receipt.planID,
      action: "retained-repair" as const,
      taskID: original.task_id,
      attemptID: original.id,
      artifact: original.artifact!,
      reason: "Signal owner disposed unexpectedly. Preserve useful work.",
    }
    await f.runtime.command(command, "owner")
    await drive(f.runtime, 2)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]!.text).toContain(command.reason)
    expect(prompts[1]!.text).toContain("Applicable Gambit")
    expect(prompts[1]).toMatchObject({
      sessionID: original.session_id,
      attemptID: original.id,
      directory: original.workspace,
      model: prompts[0]!.model,
      moveIfNeeded: false,
    })
    expect(prompts[1]!.id).not.toBe(original.message_id)
    expect(f.store.attempts(f.receipt.planID)).toHaveLength(1)
    const receipt = deliveryPage(f.repository, key)[0]!.receipt
    expect(receipt.messageID).toBe(prompts[1]!.id)
    expect(receipt.attemptID).toBe(original.id)
    expect(
      f.store
        .effects(f.receipt.planID)
        .some(
          (effect) =>
            effect.kind === "prompt" &&
            JSON.parse(effect.payload).messageID === original.message_id,
        ),
    ).toBe(true)
  } finally {
    await f.runtime.stop()
    for (const index of indexes.values()) index.close()
  }
})
