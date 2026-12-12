import { expect, test } from "bun:test"
import { chmodSync, writeFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { artifactDrift, gitAsync } from "./artifacts.ts"
import { snapshotSelectedCommit } from "./commit-selection.ts"
import {
  drive,
  fixture,
  reopenRuntime,
  runPlan,
  useRuntimeFixtureCleanup,
} from "./runtime.fixture.ts"
import { taskHandoff } from "./task-handoff.ts"
import { upsertCommitHandoff } from "./commit-handoff-store.ts"
import { canonicalProjectWorktreePath } from "./workspace-location.ts"
import type { AttemptRow } from "./store.ts"
import { observeCompletion } from "./task-completion.ts"
import { registerProject } from "../project-key.ts"
import { activateRevision } from "../projects/profile-store.ts"
import { parseProfile } from "../projects/profile.ts"

useRuntimeFixtureCleanup()

test("commit-bound preparation reuses a worker commit, memoizes autofixes and excludes source-only files", async () => {
  const f = fixture({
    shared: true,
    delayed: true,
    taskFiles: [{ name: "a", path: "src/a.rs" }],
    checkCommand: "test -f src/a.rs",
    writes: [
      { path: "src/a.rs", content: "pub fn   value()->i32{1}\n" },
      { path: "secret.rs", content: "must stay out\n" },
    ],
  })
  const fixer = join(f.root, "fix.rs.sh")
  writeFileSync(fixer, '#!/bin/sh\necho "// fixed" >> "$1"\n')
  chmodSync(fixer, 0o755)
  const project = await registerProject(f.repository, {
    directory: f.root,
    opencodeProjectID: "project",
  })
  const parsed = parseProfile({
    toolchains: [],
    verify: [{ id: "content", command: "test -f src/a.rs" }],
    fix: [{ command: fixer, files: ["**/*.rs"] }],
    audit: "off",
    source: { include: ["src/**/*.rs"], exclude: [] },
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  activateRevision(f.repository, {
    projectKey: project.key,
    profile: parsed.profile,
    author: { kind: "architect", sessionID: "owner", agent: "architect" },
    reason: "commit-bound verification",
    proofs: [
      {
        key: "verify:content",
        command: "test -f src/a.rs",
        outcome: "proven",
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        ranAt: 1,
      },
      {
        key: "fix:0",
        command: fixer,
        outcome: "proven",
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        ranAt: 1,
      },
    ],
  })
  await runPlan(f)
  await drive(f.runtime, 2)
  const initial = f.store.attempts(f.receipt.planID)[0]!
  f.completeWorker(initial.session_id)
  writeFileSync(join(initial.workspace, "src/a.rs"), "pub fn   value()->i32{2}\n")
  await gitAsync(initial.workspace, ["add", "--", "src/a.rs"])
  await gitAsync(initial.workspace, ["commit", "-m", "feat(test): precommit selected source"])
  const sourceHead = await gitAsync(initial.workspace, ["rev-parse", "HEAD"])
  const policy = {
    ...JSON.parse(initial.policy),
    agent: "lazers-implementor",
    completionTool: "lz-complete-implementation",
    completionFailureLimit: 5,
    inlineChecks: true,
    commitHandoff: true,
  }
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify(policy),
      initial.id,
    )
    observeCompletion(f.store, db, initial, initial.message_id, {
      type: "CHECK",
      result: JSON.stringify({
        summary: "selected source",
        evidence: ["private candidate"],
        commitPaths: ["src/a.rs"],
        leaveUncommittedPaths: ["secret.rs", "fix.rs.sh"],
        commitMessage: "feat: verify private candidate",
      }),
      assistantID: "assistant",
      callID: "call-1",
    })
  })
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const plan = f.store.plan(f.receipt.planID)!
  const candidate = Reflect.get(f.runtime, "verificationCandidate") as {
    prepareVerificationCandidate: (...args: unknown[]) => Promise<string>
  }
  const fence = f.store.claim(f.runtime.owner)!
  const first = await candidate.prepareVerificationCandidate(
    plan,
    attempt,
    f.tasks[0]!.proposal,
    fence,
  )
  expect(first).toBe("pending")
  await drive(f.runtime, 8)
  const handoff = f.store.read((db) =>
    db
      .query<{ checked_workspace: string; selected_commit: string }, [string, string, string]>(
        "SELECT checked_workspace,selected_commit FROM runner_commit_handoffs WHERE attempt_id=? AND assignment_id=? AND input_id=?",
      )
      .get(attempt.id, attempt.message_id, attempt.message_id)!,
  )
  expect(handoff.checked_workspace).toContain(".worktrees/")
  expect(handoff.selected_commit).toBe(sourceHead)
  expect(await gitAsync(initial.workspace, ["rev-parse", "HEAD"])).toBe(sourceHead)
  const privateHead = await gitAsync(handoff.checked_workspace, ["rev-parse", "HEAD"])
  expect(await gitAsync(handoff.checked_workspace, ["rev-parse", "HEAD"])).toBe(privateHead)
  expect(readFileSync(join(handoff.checked_workspace, "src/a.rs"), "utf8")).toContain("// fixed")
  expect(() => readFileSync(join(handoff.checked_workspace, "secret.rs"), "utf8")).toThrow()
  expect(readFileSync(join(attempt.workspace, "secret.rs"), "utf8")).toBe("must stay out\n")
  const second = await candidate.prepareVerificationCandidate(
    plan,
    f.store.attempts(f.receipt.planID)[0]!,
    f.tasks[0]!.proposal,
    fence,
  )
  expect(["ready", "prepared"]).toContain(second)
  expect(await gitAsync(handoff.checked_workspace, ["rev-parse", "HEAD"])).toBe(privateHead)
  await f.runtime.stop()
  const reopened = reopenRuntime(f)
  const recovered = reopened.store.read((db) =>
    db
      .query<{ checked_workspace: string }, [string, string, string]>(
        "SELECT checked_workspace FROM runner_commit_handoffs WHERE attempt_id=? AND assignment_id=? AND input_id=?",
      )
      .get(attempt.id, attempt.message_id, attempt.message_id)!,
  )
  expect(recovered.checked_workspace).toBe(handoff.checked_workspace)
  await reopened.runtime.stop()
})

test("a committed handoff keeps its approved SHA while later workspace edits stay visible", async () => {
  const f = fixture({ shared: true, delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const taskID = f.tasks[0]!.id
  const authoredSummary = "accepted result detail ".repeat(400)
  const authoredEvidence = Array.from(
    { length: 24 },
    (_, index) => `evidence-${index}: ${authoredSummary}`,
  )
  await Bun.write(`${f.root}/a.txt`, "approved\n")
  const selected = await snapshotSelectedCommit({
    directory: f.root,
    commitPaths: ["a.txt"],
    commitMessage: "feat: preserve approved source",
    parent: f.base,
  })
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=?,artifact=?,state='accepted' WHERE id=?").run(
      JSON.stringify({
        agent: "lazers-implementor",
        completionTool: "lz-complete-implementation",
        completionFailureLimit: 5,
        commitHandoff: true,
      }),
      selected.commit,
      attempt.id,
    )
    db.query(
      `INSERT INTO runner_task_results(attempt_id,assignment_id,input_id,state,result,assistant_id)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      attempt.id,
      attempt.message_id,
      attempt.message_id,
      "accepted",
      JSON.stringify({
        summary: authoredSummary,
        evidence: authoredEvidence,
        observations: authoredEvidence,
      }),
      "assistant",
    )
    const evidence = db.query(
      `INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,assertion_id,kind,artifact,body,created_at)
       VALUES(?,?,?,?,NULL,'verification',?,?,?)`,
    )
    for (let index = 0; index < 140; index++)
      evidence.run(
        `handoff-evidence-${index}`,
        f.receipt.planID,
        taskID,
        attempt.id,
        selected.commit,
        JSON.stringify({ id: `check-${index}`, exitCode: 0, phasesComplete: true }),
        index,
      )
  })
  await Bun.write(`${f.root}/b.txt`, "unapproved follow-up\n")
  // The source index is allowed to contain the selected bytes. Drift compares the live tree to
  // the approved artifact, not to the source index, so this remains approved and is not reported.
  await gitAsync(f.root, ["add", "--", "a.txt"])
  const drift = await artifactDrift(f.root, selected.commit, selected.commitPaths, selected.parent)
  expect(drift.paths).toEqual(["b.txt"])
  f.store.recordOnce(f.receipt.planID, taskID, "COMMITTED_WORKSPACE_DRIFT", {
    attemptID: attempt.id,
    workspace: f.root,
    approvedArtifact: selected.commit,
    head: drift.head ?? null,
    paths: drift.paths,
  })

  const handoff = f.store.read((db) =>
    taskHandoff(db, {
      projectDirectory: f.repository.projectDirectory,
      planID: f.receipt.planID,
      taskID,
    }),
  )
  expect(handoff?.retainedWorkspace).toEqual({
    directory: f.root,
    approvedArtifact: selected.commit,
    head: drift.head ?? null,
    dirtyPaths: ["b.txt"],
  })
  expect(handoff?.acceptedResult?.artifact).toBe(selected.commit)
  expect(handoff?.acceptedResult?.result?.summary).toBe(authoredSummary)
  expect(handoff?.acceptedResult?.result?.evidence).toEqual(authoredEvidence)
  expect(handoff?.acceptedResult?.result?.observations).toEqual(authoredEvidence)
  expect(
    handoff?.checkEvidence
      .filter((check) => check.id.startsWith("handoff-evidence-"))
      .map((check) => check.id),
  ).toEqual(Array.from({ length: 140 }, (_, index) => `handoff-evidence-${index}`).reverse())
})

test("a lost candidate-worktree acknowledgement is reconciled without double creation", async () => {
  const f = fixture({ shared: true, delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await runPlan(f)
  await drive(f.runtime, 2)
  const attempt = f.store.attempts(f.receipt.planID)[0]!
  const handoffID = "lost-candidate-ack"
  const requested = canonicalProjectWorktreePath(f.root, `verification-${handoffID}`)
  f.store.atomic((db) => {
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(
      JSON.stringify({
        agent: "lazers-implementor",
        completionTool: "lz-complete-implementation",
        completionFailureLimit: 5,
        commitHandoff: true,
      }),
      attempt.id,
    )
    upsertCommitHandoff(db, {
      attemptID: attempt.id,
      assignmentID: attempt.message_id,
      inputID: attempt.message_id,
      sourceHead: f.base,
      selectedCommit: f.base,
      checkedCommit: null,
      finalCommit: null,
      commitMessage: null,
      selectedPaths: [],
      excludedPaths: [],
      checkedWorkspace: null,
      handoffID,
      submissionCallID: null,
      terminalEvent: null,
      terminalFeedback: null,
      terminalScore: null,
    })
    observeCompletion(f.store, db, attempt, attempt.message_id, {
      type: "CHECK",
      result: JSON.stringify({ summary: "recover", evidence: ["native"] }),
      assistantID: "assistant",
      callID: "call-recover",
    })
  })
  const committedAttempt = f.store.attempts(f.receipt.planID).find((row) => row.id === attempt.id)!

  // Simulate a native worktree call that succeeded but whose acknowledgement was lost.
  await f.host.worktree({ directory: requested, base: f.base })
  const originalWorktree = f.host.worktree
  let createCalls = 0
  f.host.worktree = async (input) => {
    createCalls++
    return originalWorktree(input)
  }
  const candidateRuntime = f.runtime as unknown as {
    verificationCandidate: {
      ensureCommitHandoffWorkspace(
        plan: unknown,
        attempt: AttemptRow,
        fence: number,
      ): Promise<boolean>
    }
  }
  const adopted = await candidateRuntime.verificationCandidate.ensureCommitHandoffWorkspace(
    f.store.plan(f.receipt.planID)!,
    committedAttempt,
    f.store.claim(f.runtime.owner)!,
  )

  expect(adopted).toBe(true)
  expect(createCalls).toBe(0)
  expect(
    f.store.read(
      (db) =>
        db
          .query<{ checked_workspace: string | null }, [string, string, string]>(
            "SELECT checked_workspace FROM runner_commit_handoffs WHERE attempt_id=? AND assignment_id=? AND input_id=?",
          )
          .get(committedAttempt.id, committedAttempt.message_id, committedAttempt.message_id)
          ?.checked_workspace,
    ),
  ).toBe(requested)
})

test("selected untracked bytes stay approved while a clean source-head advance is retained", async () => {
  const f = fixture({ shared: true, delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await Bun.write(`${f.root}/new.txt`, "approved new file\n")
  const selected = await snapshotSelectedCommit({
    directory: f.root,
    commitPaths: ["new.txt"],
    commitMessage: "feat: select untracked source",
    parent: f.base,
  })
  await Bun.write(`${f.root}/source.txt`, "later source change\n")
  await gitAsync(f.root, ["add", "--", "source.txt"])
  await gitAsync(f.root, ["commit", "-m", "chore: advance source independently"])

  const drift = await artifactDrift(f.root, selected.commit, selected.commitPaths, selected.parent)
  expect(drift.headChanged).toBe(true)
  expect(drift.paths).toEqual(["source.txt"])
})
