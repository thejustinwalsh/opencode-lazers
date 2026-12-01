import { expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"
import { verificationActivitiesForDatabase } from "../../src/runner/verification-activities.ts"
import {
  drive,
  fixture,
  reopenRuntime,
  runPlan,
  submitTakeover,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

test.each([
  { boundary: "before Git", concurrent: false },
  { boundary: "after Git", concurrent: false },
  { boundary: "after Git", concurrent: true },
])(
  "a crash $boundary publication recovers source without a duplicate prompt (later author=$concurrent)",
  async ({ boundary, concurrent }) => {
    const f = fixture({
      taskFiles: [{ name: "a", path: "a.txt", scope: ["a.txt", "late.txt"] }],
      checkCommand: "printf formatted > a.txt",
      combinedCheckCommand: "true",
    })
    let armed = false
    let interrupted = false
    let snapshot = ""
    let previousHead = ""
    const record = f.store.record.bind(f.store)
    const fenced = f.store.fenced.bind(f.store)
    const recording = spyOn(f.store, "record").mockImplementation((...args) => {
      const result = record(...args)
      const payload = args[3] as {
        round?: number
        candidate?: { commit: string }
        previousHead?: string
      }
      if (args[2] === "CANDIDATE_CAPTURED" && payload.round === 1) {
        snapshot = payload.candidate!.commit
        previousHead = payload.previousHead!
        armed = true
      }
      return result
    })
    const publishing = spyOn(f.store, "fenced").mockImplementation((...args) => {
      if (armed && boundary === "after Git") {
        armed = false
        interrupted = true
        throw new Error("Simulated loss after Git update before SQLite")
      }
      const result = fenced(...args)
      if (armed && boundary === "before Git") {
        // record() is nested inside this transaction: only its return is durable.
        armed = false
        interrupted = true
        throw new Error("Simulated loss after durable capture")
      }
      return result
    })
    try {
      await runPlan(f)
      for (let tick = 0; tick < 16 && !interrupted; tick++) {
        await f.runtime.tick()
        await Promise.all(
          verificationActivitiesForDatabase(f.repository.path).map((run) => run.settled),
        )
      }
    } finally {
      recording.mockRestore()
      publishing.mockRestore()
    }
    expect(interrupted).toBe(true)
    const attempt = f.store.attempts(f.receipt.planID)[0]!
    // A separate connection must see the committed capture before runtime reopen.
    const observer = new Database(f.repository.path, { readonly: true })
    try {
      const captures = observer
        .query<{ payload: string }, [string]>(
          `SELECT payload FROM runner_transitions WHERE event='CANDIDATE_CAPTURED'
         AND json_extract(payload,'$.attemptID')=? AND json_extract(payload,'$.round')=1`,
        )
        .all(attempt.id)
      expect(captures).toHaveLength(1)
      expect(JSON.parse(captures[0]!.payload)).toMatchObject({
        candidate: { commit: snapshot },
        previousHead,
        messageID: attempt.message_id,
        round: 1,
      })
    } finally {
      observer.close()
    }
    expect(attempt.artifact).not.toBe(snapshot)
    expect(git(attempt.workspace, ["rev-parse", "HEAD"])).toBe(
      boundary === "after Git" ? snapshot : previousHead,
    )
    let expectedCandidate = snapshot
    if (concurrent) {
      writeFileSync(join(attempt.workspace, "late.txt"), "newer authored source")
      git(attempt.workspace, ["add", "late.txt"])
      git(attempt.workspace, ["commit", "-m", "Preserve later source"])
      expectedCandidate = git(attempt.workspace, ["rev-parse", "HEAD"])
    }
    const reopened = reopenRuntime(f)
    await drive(reopened.runtime, 8)
    const accepted = f.store.attempts(f.receipt.planID)[0]!
    expect(accepted).toMatchObject({
      id: attempt.id,
      artifact: expectedCandidate,
      state: "accepted",
      message_id: attempt.message_id,
      workspace: attempt.workspace,
    })
    const checks = f.store
      .effects(f.receipt.planID)
      .filter((effect) => effect.kind === "verify:content")
    expect(checks.map((effect) => JSON.parse(effect.payload).artifact)).toEqual([
      previousHead,
      expectedCandidate,
    ])
    if (concurrent)
      expect(git(attempt.workspace, ["show", `${expectedCandidate}:late.txt`])).toBe(
        "newer authored source",
      )
    expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
  },
)

test("takeover build output returns useful recovery and resubmits the same authored lineage", async () => {
  const f = fixture({
    delayed: true,
    taskFiles: [{ name: "a", path: "a.txt", scope: ["a.txt", "build.txt"] }],
    checkCommand: (_name, _path, root) =>
      `if [ ! -f '${root}/stable' ]; then printf x >> build.txt; fi; true`,
    combinedCheckCommand: "true",
  })
  await runPlan(f)
  await f.runtime.tick()
  const worker = f.store.attempts(f.receipt.planID)[0]!
  f.completeWorker(worker.session_id, "interrupted")
  const taken = await f.runtime.takeover(
    { attemptID: worker.id, reason: "Finish retained source" },
    "owner",
  )
  expect(taken.status).toBe("taken-over")
  await submitTakeover(f, worker.task_id, "submit-build")
  await drive(f.runtime, 10)
  const attempt = f.store.attempts(f.receipt.planID).at(-1)!
  expect(f.store.plan(f.receipt.planID)?.reason).toContain("did not converge")
  expect(git(attempt.workspace, ["show", `${attempt.artifact}:build.txt`])).toBe("xx")
  writeFileSync(join(f.root, "stable"), "")
  await submitTakeover(f, worker.task_id, "submit-corrected-build")
  await drive(f.runtime, 8)
  expect(f.store.attempts(f.receipt.planID)).toHaveLength(2)
  expect(f.store.attempts(f.receipt.planID).at(-1)).toMatchObject({
    id: attempt.id,
    state: "accepted",
    artifact: attempt.artifact,
  })
  expect(
    git(attempt.workspace, ["merge-base", "--is-ancestor", taken.head!, attempt.artifact!]),
  ).toBe("")
  expect(f.events.filter((event) => event.startsWith("prompt:"))).toHaveLength(1)
})
