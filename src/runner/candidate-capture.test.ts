import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "./artifacts.ts"
import {
  drive,
  fallowFinding,
  fixture,
  reopenRuntime,
  reviewOf,
  runPlan,
  scriptedReview,
  useRuntimeFixtureCleanup,
  waitForPath,
} from "./runtime.fixture.ts"

useRuntimeFixtureCleanup()

// Every run leaves another file, as a compiler's incremental directory does.
const BUILD = 'mkdir -p crate/target && printf built > "crate/target/$$.o"'
const createScope = [
  { path: "crate/", purpose: "The crate" },
  { path: "src/", purpose: "Source" },
]
const taskFiles = [{ name: "a", path: "a.txt" }]

type Fixture = ReturnType<typeof fixture>
const checked = (f: Fixture, id = "content", attemptID?: string, store = f.store) =>
  store
    .effects(f.receipt.planID)
    .filter((effect) => effect.kind === `verify:${id}`)
    .filter((effect) => !attemptID || effect.attempt_id === attemptID)
    .map((effect) => JSON.parse(effect.payload).artifact as string)
const files = (f: Fixture, commit: string) =>
  git(f.root, ["ls-tree", "-r", "--name-only", commit]).split("\n")
const attemptOf = (f: Fixture) => f.store.attempts(f.receipt.planID)[0]!

/** A check that waits, so a test can act while it runs. */
const slow = {
  useProjectVerificationDefaults: true,
  verificationTimeoutDefaults: { inactivityTimeoutMs: 20_000, hardTimeoutMs: 20_000 },
}
const waiting = (root: string, body: string) =>
  `${body}; touch '${root}/started'; while [ ! -f '${root}/release' ]; do sleep 0.02; done`
async function untilRunning(f: Fixture) {
  const driving = drive(f.runtime, 6).catch(() => {})
  await waitForPath(join(f.root, "started"))
  return driving
}
const reconcile = (f: Fixture, requestID = "reconcile") =>
  f.runtime.command({ requestID, planID: f.receipt.planID, action: "reconcile" }, "owner")

test.each([false, true])(
  "LZ-277: failing checks that write new files each run are decided once (shared=%s)",
  async (shared) => {
    const f = fixture({
      shared,
      repair: !shared,
      taskFiles,
      createScope,
      beforeCheck: BUILD,
      checkCommand: `${BUILD}; exit 101`,
    })
    await runPlan(f)
    await drive(f.runtime, 14)
    const attempts = f.store.attempts(f.receipt.planID)
    expect(attempts.map((item) => item.state)).toEqual(["failed"])
    for (const check of ["before", "content"])
      expect(checked(f, check, attempts[0]!.id)).toHaveLength(shared ? 1 : 2)
    expect(f.store.plan(f.receipt.planID)?.reason).toContain("code 101")
  },
)

test("a fix and new source written during a failing pass reach the repair", async () => {
  const f = fixture({
    repair: true,
    taskFiles,
    createScope,
    beforeCheck: "printf fixed > a.txt; mkdir -p src; printf api > src/api.ts",
    checkCommand: "exit 7",
  })
  const prompt = f.host.prompt.bind(f.host)
  const inputs: string[] = []
  const returnedFiles: string[] = []
  f.host.prompt = async (input) => {
    if (inputs.length) {
      for (const path of ["a.txt", "src/api.ts"])
        returnedFiles.push(readFileSync(join(input.directory, path), "utf8"))
    }
    inputs.push(input.sessionID)
    return prompt(input)
  }
  await runPlan(f)
  await drive(f.runtime, 14)
  const attempts = f.store.attempts(f.receipt.planID)
  expect(attempts).toHaveLength(1)
  expect(inputs).toEqual([attempts[0]!.session_id, attempts[0]!.session_id])
  expect(returnedFiles).toEqual(["fixed", "api"])
  expect(checked(f, "content", attempts[0]!.id)).toHaveLength(2)
})

test("a restart decides the recorded failure without running its check again", async () => {
  const f = fixture({
    ...slow,
    taskFiles,
    createScope,
    beforeCheck: "true",
    checkCommand: (_name, _path, root) => waiting(root, BUILD) + "; exit 9",
  })
  await runPlan(f)
  const driving = untilRunning(f)
  await waitForPath(join(f.root, "started"))
  const effect = f.store.effects(f.receipt.planID).find((e) => e.kind === "verify:content")!
  const { artifact, receiptPath } = JSON.parse(effect.payload)
  writeFileSync(join(f.root, "release"), "")
  await waitForPath(receiptPath)
  await f.runtime.stop()
  await driving
  const reopened = reopenRuntime(f, slow.verificationTimeoutDefaults)
  await drive(reopened.runtime, 10)
  expect(checked(f, "before", undefined, reopened.store)).toEqual([artifact])
  expect(checked(f, "content", undefined, reopened.store)).toEqual([artifact])
  expect(reopened.store.attempts(f.receipt.planID)[0]!.state).toBe("failed")
  expect(reopened.store.plan(f.receipt.planID)?.reason).toContain("code 9")
})

test("a Reconcile during a pass does not replace a failure recorded on its candidate", async () => {
  const f = fixture({
    ...slow,
    taskFiles,
    createScope,
    beforeCheck: BUILD,
    checkCommand: (_name, _path, root) => waiting(root, BUILD) + "; exit 9",
  })
  await runPlan(f)
  const driving = untilRunning(f)
  await waitForPath(join(f.root, "started"))
  await reconcile(f)
  writeFileSync(join(f.root, "release"), "")
  await driving
  await drive(f.runtime, 8)
  expect(checked(f, "before")).toHaveLength(1)
  expect(attemptOf(f).state).toBe("failed")
})

test.each(["uncommitted", "committed"] as const)(
  "%s source added while a passing check runs is captured and checked",
  async (how) => {
    const f = fixture({
      ...slow,
      taskFiles,
      createScope,
      checkCommand: (_name, _path, root) => waiting(root, "true"),
      combinedCheckCommand: "true",
    })
    await runPlan(f)
    const driving = untilRunning(f)
    await waitForPath(join(f.root, "started"))
    const { workspace } = attemptOf(f)
    writeFileSync(join(workspace, "late.ts"), "late")
    if (how === "committed") {
      git(workspace, ["add", "late.ts"])
      git(workspace, [
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "late",
      ])
    }
    writeFileSync(join(f.root, "release"), "")
    await driving
    await drive(f.runtime, 12)
    const { artifact, state } = attemptOf(f)
    expect(state).toBe("accepted")
    expect(files(f, artifact!)).toContain("late.ts")
    expect(checked(f)).toHaveLength(2)
    expect(checked(f).at(-1)).toBe(artifact!)
  },
)

test("edits and new source a passing check makes are captured and checked; warnings accept them", async () => {
  const warned = reviewOf(fallowFinding("a.txt", 1))
  const review = scriptedReview(warned, warned)
  const f = fixture({
    repair: true,
    taskFiles,
    createScope,
    checkCommand: "printf formatted > a.txt; mkdir -p src; printf api > src/api.ts",
    combinedCheckCommand: "test -f src/api.ts",
    fallowReview: "on",
    fallowReviewRun: review.run,
    fallowPlanReviewRun: scriptedReview(warned).run,
  })
  await runPlan(f)
  await drive(f.runtime, 18)
  const { artifact } = attemptOf(f)
  expect(f.store.attempts(f.receipt.planID)).toHaveLength(1)
  expect(f.store.plan(f.receipt.planID)?.state).toBe("accepted")
  expect(files(f, artifact!)).toEqual(["a.txt", "seed.txt", "src/api.ts"])
  expect(checked(f)).toHaveLength(2)
  expect(checked(f).at(-1)).toBe(artifact!)
})

test("a held check keeps its result until a Reconcile, which captures what was added", async () => {
  const f = fixture({
    taskFiles,
    createScope,
    beforeCheck: BUILD,
    checkCommand: "test -f added.ts && exit 5; exit 127",
  })
  await runPlan(f)
  await drive(f.runtime, 14)
  expect(f.store.plan(f.receipt.planID)?.state).toBe("blocked")
  expect(checked(f)).toHaveLength(1)
  writeFileSync(join(attemptOf(f).workspace, "added.ts"), "added by the Architect")
  await reconcile(f)
  await drive(f.runtime, 14)
  expect(checked(f)).toHaveLength(2)
  expect(files(f, checked(f)[1]!)).toContain("added.ts")
  expect(f.store.plan(f.receipt.planID)?.reason).toContain("code 5")
})

test("a resumed worker's new work is a new candidate, not the earlier failure", async () => {
  const f = fixture({
    taskFiles,
    createScope,
    beforeCheck: BUILD,
    checkCommand: `${BUILD}; test -f src/retained.ts`,
    combinedCheckCommand: "true",
  })
  await runPlan(f)
  await drive(f.runtime, 12)
  const attempt = attemptOf(f)
  const [first] = checked(f)
  expect(attempt.state).toBe("failed")
  // From here its checks write nothing new, so the pass can be accepted.
  writeFileSync(join(attempt.workspace, ".gitignore"), "crate/target/\n")
  git(attempt.workspace, ["rm", "-r", "--cached", "-q", "crate/target"])
  await f.runtime.command(
    {
      requestID: "resume",
      planID: f.receipt.planID,
      action: "resume",
      taskID: attempt.task_id,
      attemptID: attempt.id,
      reason: "Add the retained source.",
    },
    "owner",
  )
  expect(existsSync(attempt.workspace)).toBe(true)
  const source = join(attempt.workspace, "src/retained.ts")
  await Bun.write(source, "retained")
  await drive(f.runtime, 14)
  const latest = checked(f).at(-1)!
  expect(latest).not.toBe(first)
  expect(files(f, latest)).toContain("src/retained.ts")
})

test("a failing combined check that writes files is decided once and holds for the Architect", async () => {
  const f = fixture({ taskFiles, combinedCheckCommand: `${BUILD}; exit 3` })
  await runPlan(f)
  await drive(f.runtime, 16)
  const plan = f.store.plan(f.receipt.planID)!
  expect(plan).toMatchObject({
    state: "blocked",
    reason: "Combined artifact verification failed",
  })
  expect(
    f.store.effects(plan.id).filter((effect) => effect.kind.startsWith("graph-verify:")),
  ).toHaveLength(1)
  const attempt = attemptOf(f)
  const result = await f.runtime.command(
    {
      requestID: "return-combined-finding",
      action: "request-changes",
      taskID: attempt.task_id,
      planID: plan.id,
      reason: "Correct the failing integration behavior.",
    },
    "owner",
  )
  expect(result).toMatchObject({
    status: "changes-requested",
    attemptID: attempt.id,
    sessionID: attempt.session_id,
  })
})
