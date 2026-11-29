import { expect } from "bun:test"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "../artifacts.ts"
import { drive, fixture, runPlan } from "../runtime.fixture.ts"

const idle = {
  busy: false,
  pendingInput: false,
  pendingPermissions: 0,
  pendingForms: 0,
  observationUnstable: false,
}

/**
 * A retained repair whose native turn succeeds on its exact repair input, then fails its task
 * check: same attempt, failed node and attempt, blocked plan, no pending effects. The check fails
 * while the returned `breakCheck` marker exists, so a later continuation can pass.
 */
export async function retainedRepairVerificationFailure(
  options: { captureFailure?: boolean } = {},
) {
  // The plan data directory is outside every worktree and removed with the fixture.
  const markerIn = (root: string) => join(root, "data", "break-check")
  const f = fixture({
    commit: true,
    taskFiles: [
      { name: "a", path: "a.txt", scope: ["a.txt", "repair-notes.txt", "repair-progress.txt"] },
    ],
    checkCommand: (name, path, root) =>
      `test "$(cat ${path})" = "${name}" && test ! -e "${markerIn(root)}"`,
  })
  const planID = f.receipt.planID
  const task = f.tasks[0]!
  const marker = markerIn(f.root)
  await runPlan(f)
  await f.runtime.tick()
  await drive(f.runtime, 10)
  expect(f.store.plan(planID)?.state).toBe("accepted")
  const original = f.store.attempts(planID)[0]!
  const artifact = f.store.nodes(planID)[0]!.artifact!
  const worker = f.sessions.get(original.session_id)!
  Object.assign(worker, idle)
  // Each later turn commits a new candidate, as the live repair did.
  const prompt = f.host.prompt
  let turns = 0
  f.host.prompt = async (input) => {
    const checkout = f.sessions.get(input.sessionID)!.directory
    // A resumed worker keeps the work it finds in its checkout, staged or not.
    git(checkout, ["add", "-A"])
    await prompt(input)
    turns += 1
    writeFileSync(join(checkout, "repair-notes.txt"), `repair turn ${turns}\n`)
    git(checkout, ["add", "repair-notes.txt"])
    git(checkout, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      `Repair turn ${turns}`,
    ])
    // A HEAD that no longer descends from the base makes candidate capture fail before any
    // check runs.
    if (options.captureFailure && turns === 1)
      git(checkout, [
        "update-ref",
        "HEAD",
        git(checkout, ["commit-tree", "HEAD^{tree}", "-m", "unrelated history"]),
      ])
  }
  if (!options.captureFailure) writeFileSync(marker, "fail the repaired candidate")
  const requested = await f.runtime.command(
    {
      requestID: "retained-repair-before-failed-check",
      planID,
      action: "retained-repair",
      taskID: task.id,
      attemptID: original.id,
      artifact,
      reason: "Finish the remaining retained work.",
    },
    "owner",
  )
  expect(requested).toMatchObject({ status: "retained-repair-requested" })
  const repair = f.store.latestRetainedRepair<{ operationID: string; messageID: string }>(
    planID,
    task.id,
  )!
  await drive(f.runtime, 10)
  const failed = f.store.attempts(planID)[0]!
  expect(failed).toMatchObject({
    id: original.id,
    state: "failed",
    message_id: repair.messageID,
    session_id: original.session_id,
    workspace: original.workspace,
  })
  expect(f.store.nodes(planID)[0]?.state).toBe("failed")
  expect(f.store.plan(planID)?.state).toBe("blocked")
  expect(worker).toMatchObject({ outcome: "succeeded", turn: { inputID: repair.messageID } })
  Object.assign(worker, idle)
  // Restore the checkout to the attempt's recorded candidate, which no check failed on.
  const releaseCapture = () =>
    git(original.workspace, ["reset", "--hard", f.store.attempts(planID)[0]!.artifact!])
  const breakCheck = (broken: boolean) => {
    if (broken) writeFileSync(marker, "fail")
    else if (existsSync(marker)) rmSync(marker)
  }
  return { f, planID, task, original, artifact, repair, failed, worker, breakCheck, releaseCapture }
}
