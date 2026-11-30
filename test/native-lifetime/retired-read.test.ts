import { expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ProgressAssignment } from "../../src/progress/recorder.ts"
import {
  progressReconstructionDiagnostics,
  registerProgressReconstruction,
  type ReconstructionParticipant,
} from "../../src/progress/reconstruction.ts"
import { TaskRepository } from "../../src/storage.ts"

const until = async (ready: () => boolean, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await Bun.sleep(5)
  }
}

/**
 * `isClosed` is the probe for late access: `TaskRepository` reopens lazily on any use, so a
 * probe through its private `connection` getter (the old assertion) reopened the handle itself.
 */
test("probing a closed repository does not reopen it, and any late use does", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "lazers-native-lifetime-")))
  try {
    const repository = new TaskRepository(join(directory, "tasks.sqlite"), directory)
    repository.close()
    expect(repository.isClosed).toBe(true)
    expect(repository.isClosed).toBe(true)
    repository.read((db) => db.query("SELECT 1").get())
    expect(repository.isClosed).toBe(false)
    repository.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

/**
 * A participant retired while its native read is suspended keeps no ownership: its late
 * continuation sees `isCurrent() === false` and never reaches its closed store, while the
 * replacement takes the session over and the retired read is settled in diagnostics.
 */
test("a retired native read is fenced from its closed store while the replacement recovers", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "lazers-native-lifetime-")))
  const databasePath = join(directory, "tasks.sqlite")
  const assignment: ProgressAssignment = {
    projectID: "project",
    taskID: "task",
    planID: "plan",
    attemptID: "attempt",
    attemptState: "running",
    agentID: "lazers-implementor",
    sessionID: "ses-retired",
    assignedMessageID: "msg",
    workspace: directory,
  }
  const oldRepository = new TaskRepository(databasePath, directory)
  const releaseOld = Promise.withResolvers<void>()
  let oldStarted = false
  let oldContinued: boolean | undefined
  let replacementReads = 0
  const common = { databasePath, projectDirectory: directory, projectID: "project" }
  const participant = (reconstruct: ReconstructionParticipant["reconstruct"]) => ({
    assignments: () => [assignment],
    assignmentForSession: () => assignment,
    reconstruct,
  })
  const old = registerProgressReconstruction({
    ...common,
    participant: participant(async (_assignment, isCurrent, readStarted) => {
      const finish = readStarted("get")
      oldStarted = true
      await releaseOld.promise
      finish("succeeded")
      oldContinued = isCurrent()
      // The production participant reads its store only while current.
      if (oldContinued) oldRepository.read((db) => db.query("SELECT 1").get())
      return "complete"
    }),
  })
  let replacement: ReturnType<typeof registerProgressReconstruction> | undefined
  try {
    await until(() => oldStarted)
    old.dispose()
    oldRepository.close()
    expect(
      progressReconstructionDiagnostics(databasePath, directory, "project").coordinator.work
        .outstandingRetiredReads,
    ).toBe(1)

    replacement = registerProgressReconstruction({
      ...common,
      participant: participant(async () => {
        replacementReads++
        return "complete"
      }),
    })
    await until(() => replacementReads === 1)

    releaseOld.resolve()
    await until(() => oldContinued !== undefined)
    await Bun.sleep(20)
    expect(oldContinued).toBe(false)
    expect(oldRepository.isClosed).toBe(true)
    expect(replacementReads).toBe(1)
    expect(
      progressReconstructionDiagnostics(databasePath, directory, "project").coordinator.work
        .outstandingRetiredReads,
    ).toBe(0)
  } finally {
    releaseOld.resolve()
    replacement?.dispose()
    old.dispose()
    oldRepository.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
