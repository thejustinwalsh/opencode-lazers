import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { git } from "./artifacts.ts"
import {
  drive,
  fixture,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { latestCommitHandoff } from "./commit-handoff-store.ts"

useRuntimeFixtureCleanup()

test("shared review feedback verifies a warm worker after the checkout advances", async () => {
  const f = fixture({
    shared: true,
    delayed: true,
    managedCompletion: true,
    workerAgent: "lazers-implementor",
    taskFiles: [{ name: "a", path: "a.txt" }],
    protectedScope: ["sibling.txt"],
    checkCommand: "test -f a.txt",
    combinedCheckCommand: "test -f a.txt",
  })
  const planID = f.receipt.planID
  f.host.completionInput = async (sessionID) => ({
    inputID: f.sessions.get(sessionID)!.turn!.inputID!,
    restartInputs: [],
  })
  f.runtime.setCompletionJevJudge(async () => ({ accepted: true, score: 1, feedback: "accepted" }))
  await runPlan(f)
  await drive(f.runtime, 2)
  const initial = f.store.attempts(planID)[0]!
  const packet = {
    selfEvaluation: {
      worked: "The selected change passed its required check.",
      wentWrong: "No check failed.",
      struggled: "No obstacle remained.",
      recommendations: "Ready for Architect review.",
    },
  }
  const complete = async (round: string) => {
    const submit = (input: unknown, step: string) =>
      f.runtime.submitTaskResult(
        "lz-complete-implementation",
        input,
        initial.session_id,
        "lazers-implementor",
        `assistant-${round}`,
        undefined,
        `call-${round}-${step}`,
      )
    const checked = submit(
      {
        summary: "Implemented a",
        evidence: ["a.txt has the selected change"],
        commitPaths: ["a.txt"],
        commitMessage: `feat(test): implement ${round}`,
      },
      "work",
    )
    await drive(f.runtime, 8)
    expect(await checked).toMatchObject({ status: "need-self-eval-packet" })
    const result = await submit(packet, "packet")
    expect(result).toHaveProperty("approvedCommit")
    f.completeWorker(initial.session_id)
    await drive(f.runtime, 8)
    expect(f.store.node(planID, initial.task_id)?.state).toBe("accepted")
  }
  await complete("initial")

  const commit = (path: string, content: string) => {
    writeFileSync(join(f.root, path), content)
    git(f.root, ["add", "--", path])
    git(f.root, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      `feat(test): update ${path}`,
    ])
    return git(f.root, ["rev-parse", "HEAD"])
  }
  const sibling = commit("sibling.txt", "Already integrated sibling work\n")
  const returned = await f.runtime.command(
    {
      requestID: "return-shared-worker",
      planID,
      taskID: initial.task_id,
      action: "request-changes",
      reason: "Refine a.txt on the current shared branch.",
    },
    "owner",
  )
  expect(returned).toMatchObject({
    status: "changes-requested",
    attemptID: initial.id,
    sessionID: initial.session_id,
  })
  await drive(f.runtime, 3)
  const revision = commit("a.txt", "Revised after feedback\n")
  await complete("revision")
  expect(f.store.attempts(planID)).toHaveLength(1)
  expect(f.store.node(planID, initial.task_id)?.artifact).toBe(revision)
  expect(git(f.root, ["rev-parse", `${revision}^`])).toBe(sibling)
  expect(git(f.root, ["show", `${revision}:sibling.txt`])).toBe("Already integrated sibling work")
})

test("retries Git finalization after Jev without judging the packet twice", async () => {
  const f = fixture({
    shared: false,
    delayed: true,
    checkCommand: "test -f a.txt",
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  await runPlan(f)
  await drive(f.runtime, 2)

  const attempt = f.store.attempts(f.receipt.planID)[0]!
  f.completeWorker(attempt.session_id)
  const inputID = f.sessions.get(attempt.session_id)?.turn?.inputID
  if (!inputID) throw new Error("The fixture worker did not settle a native input")
  f.host.completionInput = async () => ({
    inputID: f.sessions.get(attempt.session_id)?.turn?.inputID ?? inputID,
    restartInputs: [inputID],
  })

  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify({
        ...JSON.parse(attempt.policy),
        agent: "lazers-implementor",
        completionTool: "lz-complete-implementation",
        completionFailureLimit: 5,
        inlineChecks: true,
        commitHandoff: true,
      }),
      attempt.id,
    )
  })

  const work = {
    summary: "implemented a",
    evidence: ["a.txt contains the requested implementation"],
    commitPaths: ["a.txt"],
    commitMessage: "feat(test): preserve accepted work",
  }
  const workPromise = f.runtime.submitTaskResult(
    "lz-complete-implementation",
    work,
    attempt.session_id,
    "lazers-implementor",
    "assistant-1",
    undefined,
    "call-work",
  )
  await drive(f.runtime, 6)
  const workReply = await workPromise
  expect(workReply).toMatchObject({ status: "need-self-eval-packet" })

  let judgeCalls = 0
  f.runtime.setCompletionJevJudge(async () => {
    judgeCalls++
    return { accepted: true, score: 1, feedback: "accepted" }
  })

  // An invalid signing preference is a real finalization failure. The durable JEV decision must
  // survive it, so the retry below can finish Git without charging Jev again.
  git(attempt.workspace, ["config", "--local", "--add", "commit.gpgsign", "invalid"])
  const packet = {
    selfEvaluation: {
      worked: "The requested file was implemented.",
      wentWrong: "Nothing went wrong.",
      struggled: "No obstacle remained.",
      recommendations: "No follow-up is needed.",
    },
  }
  const failed = await f.runtime.submitTaskResult(
    "lz-complete-implementation",
    packet,
    attempt.session_id,
    "lazers-implementor",
    "assistant-1",
    undefined,
    "call-packet-1",
  )
  expect(failed).toMatchObject({ status: "commit-pending" })
  expect(judgeCalls).toBe(1)

  const reboundAttempt = f.store.attempt(attempt.id)!
  const beforeRetry = f.store.read((db) =>
    latestCommitHandoff(db, { attemptID: attempt.id, assignmentID: reboundAttempt.message_id }),
  )
  expect(beforeRetry?.terminalEvent).toBe("JEV_ACCEPTED")
  expect(beforeRetry?.finalCommit).toBeNull()

  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  reopened.runtime.setCompletionJevJudge(async () => {
    judgeCalls++
    throw new Error("A saved terminal judgment must not run Jev again")
  })
  git(attempt.workspace, [
    "config",
    "--local",
    "--fixed-value",
    "--unset",
    "commit.gpgsign",
    "invalid",
  ])
  const passed = await reopened.runtime.submitTaskResult(
    "lz-complete-implementation",
    packet,
    attempt.session_id,
    "lazers-implementor",
    "assistant-1",
    undefined,
    "call-packet-2",
  )
  if (
    !passed ||
    typeof passed !== "object" ||
    !("approvedCommit" in passed) ||
    typeof passed.approvedCommit !== "string"
  )
    throw new Error(`Missing approved commit in ${JSON.stringify(passed)}`)
  expect(passed).toMatchObject({ status: "passed" })
  const { approvedCommit } = passed
  expect(judgeCalls).toBe(1)

  const liveAttempt = reopened.store.attempt(attempt.id)!
  const handoff = reopened.store.read((db) =>
    latestCommitHandoff(db, { attemptID: attempt.id, assignmentID: liveAttempt.message_id }),
  )
  expect(handoff?.finalCommit).toBe(approvedCommit)
  const restart = {
    inputID: "restart-after-pass",
    restartInputs: [handoff!.inputID, liveAttempt.message_id],
  }
  f.host.completionInput = async () => restart
  expect(
    await reopened.runtime.submitTaskResult(
      "lz-complete-implementation",
      packet,
      attempt.session_id,
      "lazers-implementor",
      "resumed-assistant",
      undefined,
      "resumed-completion",
    ),
  ).toMatchObject({ status: "passed", approvedCommit })
  expect(judgeCalls).toBe(1)

  const ref = `refs/lazers/runner/${Buffer.from(handoff!.handoffID, "utf8").toString("hex")}/final`
  expect(git(attempt.workspace, ["rev-parse", "--verify", `${ref}^{commit}`])).toBe(approvedCommit)
  expect(
    git(attempt.workspace, ["for-each-ref", "--format=%(refname)", "refs/lazers/runner"])
      .split("\n")
      .filter(Boolean),
  ).toEqual([ref])
  f.completeWorker(attempt.session_id)
  f.sessions.get(attempt.session_id)!.turn = { ...restart, state: "completed" }
  await reopened.runtime.checkIdleSubmission(attempt.session_id)
  await drive(reopened.runtime, 2)
  expect(reopened.store.attempt(attempt.id)).toMatchObject({
    state: "accepted",
    artifact: approvedCommit,
  })
  expect(judgeCalls).toBe(1)
})
