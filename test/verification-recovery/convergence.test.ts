import { expect, spyOn, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"
import {
  drive,
  fixture,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

const taskFiles = [{ name: "a", path: "a.txt", scope: ["a.txt", "build.txt"] }]
const mutating = (root: string) =>
  `if [ ! -f '${root}/stable' ]; then printf x >> build.txt; fi; true`

function legacyReceipts(f: ReturnType<typeof fixture>, kind: string) {
  const record = f.store.record.bind(f.store)
  return spyOn(f.store, "record").mockImplementation((...args) => {
    const result = record(...args)
    if (args[2] === "EFFECT_COMPLETED")
      f.store.atomic((db) =>
        db
          .query(
            "UPDATE runner_effects SET payload=json_remove(payload,'$.messageID') WHERE plan_id=? AND kind=? AND state='completed'",
          )
          .run(f.receipt.planID, kind),
      )
    return result
  })
}

test("passing checks with changing output stop, preserve unchecked work and recover without a prompt", async () => {
  const f = fixture({
    taskFiles,
    checkCommand: (_name, _path, root) => mutating(root),
    combinedCheckCommand: "true",
  })
  await runPlan(f)
  await drive(f.runtime, 10)
  const planID = f.receipt.planID
  const attempt = f.store.attempts(planID)[0]!
  expect(f.store.plan(planID)?.state).toBe("blocked")
  expect(f.store.plan(planID)?.reason).toContain("did not converge")
  expect(attempt.state).toBe("verifying")
  expect(git(attempt.workspace, ["show", `${attempt.artifact}:build.txt`])).toBe("xx")
  const checks = () => f.store.effects(planID).filter((effect) => effect.kind === "verify:content")
  expect(checks()).toHaveLength(2)
  expect(checks().every((effect) => JSON.parse(effect.receipt!).check.exitCode === 0)).toBe(true)
  expect(JSON.parse(checks().at(-1)!.payload).artifact).not.toBe(attempt.artifact)
  const reopened = reopenRuntime(f)
  await drive(reopened.runtime, 4)
  expect(checks()).toHaveLength(2)
  expect(f.store.plan(planID)?.state).toBe("blocked")

  writeFileSync(join(f.root, "stable"), "")
  await reopened.runtime.command(
    { requestID: "correct-generator", planID, action: "reconcile" },
    "owner",
  )
  await drive(reopened.runtime, 8)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  const accepted = f.store.attempts(planID)[0]!
  expect(checks()).toHaveLength(3)
  expect(JSON.parse(checks().at(-1)!.payload).artifact).toBe(accepted.artifact)
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
  expect(readFileSync(join(f.root, "dirty-sentinel.txt"), "utf8")).toBe("preserve me")
})

test("legacy effects without messageID decide a mutating failure on its original candidate", async () => {
  const f = fixture({
    taskFiles,
    checkCommand: "printf x >> build.txt; exit 9",
    combinedCheckCommand: "true",
  })
  // Strip only the historical optional field, leaving real execution and receipts intact.
  const historical = legacyReceipts(f, "verify:content")
  try {
    await runPlan(f)
    await drive(f.runtime, 10)
  } finally {
    historical.mockRestore()
  }
  const effects = f.store
    .effects(f.receipt.planID)
    .filter((effect) => effect.kind === "verify:content")
  expect(effects).toHaveLength(1)
  expect(JSON.parse(effects[0]!.receipt!).check.exitCode).toBe(9)
  expect(f.store.attempts(f.receipt.planID)[0]?.state).toBe("failed")
  expect(f.store.plan(f.receipt.planID)?.reason).toContain("code 9")
})

test("legacy mechanical preparation without messageID is reused, not replayed forever", async () => {
  const f = fixture({
    taskFiles: [{ name: "export const value=1", path: "src/result.ts" }],
    checkCommand: "bun fmt --check src/result.ts",
    combinedCheckCommand: "true",
  })
  const historical = legacyReceipts(f, "mechanical-fix")
  try {
    await runPlan(f)
    await drive(f.runtime, 8)
  } finally {
    historical.mockRestore()
  }
  expect(f.store.plan(f.receipt.planID)?.state).toBe("accepted")
  expect(
    f.store.effects(f.receipt.planID).filter((effect) => effect.kind === "mechanical-fix"),
  ).toHaveLength(1)
})

test.each([false, true])(
  "a corrected same-source continuation reruns its failed check and preserves the legacy=%s receipt",
  async (legacy) => {
    const f = fixture({
      taskFiles: [{ name: "a", path: "a.txt" }],
      checkCommand: (_name, _path, root) => `test -f '${root}/corrected'`,
      combinedCheckCommand: "true",
    })
    const historical = legacy ? legacyReceipts(f, "verify:content") : undefined
    try {
      await runPlan(f)
      await drive(f.runtime, 8)
    } finally {
      historical?.mockRestore()
    }
    const planID = f.receipt.planID
    const original = f.store.attempts(planID)[0]!
    const failed = f.store.effects(planID).find((effect) => effect.kind === "verify:content")!
    expect(original.state).toBe("failed")
    writeFileSync(join(f.root, "corrected"), "")
    await f.runtime.command(
      {
        requestID: "resume-corrected-environment",
        planID,
        action: "resume",
        taskID: original.task_id,
        attemptID: original.id,
        reason: "Corrected external prerequisite",
      },
      "owner",
    )
    await drive(f.runtime, 8)
    const accepted = f.store.attempts(planID)[0]!
    expect(accepted).toMatchObject({
      id: original.id,
      state: "accepted",
      artifact: original.artifact,
    })
    expect(accepted.message_id).not.toBe(original.message_id)
    const checks = f.store.effects(planID).filter((effect) => effect.kind === "verify:content")
    expect(checks).toHaveLength(2)
    expect(checks[0]!.receipt).toBe(failed.receipt)
    expect(checks.map((effect) => JSON.parse(effect.receipt!).check.exitCode)).toEqual([1, 0])
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(2)
  },
)
