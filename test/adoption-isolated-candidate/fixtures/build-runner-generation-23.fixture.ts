import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { validProposal } from "../../proposal.ts"

const baseline = "1d65b7d5d9908691457345db8f8cc36809404ede"
const root = resolve(process.argv[2] ?? "")
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" })
if (git("rev-parse", "HEAD").trim() !== baseline || git("status", "--porcelain", "-uno"))
  throw new Error(`Expected a clean tracked checkout of ${baseline}`)

function oldSource<T>(path: string): Promise<T> {
  return import(pathToFileURL(join(root, "src", path)).href)
}
const { prepareDatabase } =
  await oldSource<typeof import("../../../src/core/load.ts")>("core/load.ts")
const { RunnerStore } =
  await oldSource<typeof import("../../../src/runner/store.ts")>("runner/store.ts")
const { stageReview } = await oldSource<
  typeof import("../../../src/runner/integration-review/store.ts")
>("runner/integration-review/store.ts")
const { currentAdoptionInputFingerprint } = await oldSource<
  typeof import("../../../src/runner/adoption-preparation.ts")
>("runner/adoption-preparation.ts")

const dataDirectory = mkdtempSync(join(tmpdir(), "lazers-runner-g23-fixture-"))
const projectDirectory = "/synthetic/lazers-runner-g23"
const projectID = "synthetic-runner-g23"
const owner = "ses-g23-architect"
const taskID = "73000000-0000-4000-8000-000000000001"
const attemptID = "73000000-0000-4000-8000-000000000002"
const adoptionID = "73000000-0000-4000-8000-000000000003"
const baseCommit = "a".repeat(40)
const oldArtifact = "b".repeat(40)
const descendantCommit = "c".repeat(40)
const workspace = `${projectDirectory}.worktrees/retained`
const now = 1796083200000

async function populate(repository: Awaited<ReturnType<typeof prepareDatabase>>["repository"]) {
  const runner = new RunnerStore(repository)
  const proposal = validProposal()
  repository.insert({
    schemaVersion: 1,
    id: taskID,
    revision: 1,
    status: "submitted",
    createdAt: new Date(now).toISOString(),
    provenance: {
      projectID,
      projectDirectory,
      workspaceDirectory: projectDirectory,
      sessionID: owner,
      startingRevision: { kind: "git", commit: baseCommit },
    },
    proposal,
  })
  const { planID } = runner.submit(
    {
      requestID: "g23-plan",
      objective: "Preserve a failed attempt and its pending descendant adoption",
      draft: true,
      workspaceMode: "isolated",
      baseCommit,
      nodes: [{ taskID, revision: 1 }],
      dependencies: [],
      integrationOrder: [taskID],
      verification: proposal.verification,
      acceptance: proposal.acceptance,
    },
    owner,
  )
  runner.atomic((db) => {
    // Seed a stopped attempt without running a worker, then use the old adoption and review APIs.
    db.query("UPDATE runner_plans SET state='blocked' WHERE id=?").run(planID)
    db.query("UPDATE runner_nodes SET state='failed',artifact=? WHERE plan_id=?").run(
      oldArtifact,
      planID,
    )
    db.query(
      `INSERT INTO runner_attempts(
         id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,
         base_commit,artifact,policy,state,started_at
       ) VALUES(?,?,?,?,1,'ses-g23-worker','msg-g23-worker',?,?,?,?,'failed',?)`,
    ).run(
      attemptID,
      planID,
      projectDirectory,
      taskID,
      workspace,
      baseCommit,
      oldArtifact,
      "{}",
      now,
    )
  })

  const plan = runner.plan(planID)!
  const inputFingerprint = runner.atomic((db) => {
    const adoption = runner.createAdoption({
      id: adoptionID,
      planID,
      taskID,
      writeScope: proposal.writeScope,
      requestID: "g23-adoption",
      owner,
      expectedVersion: plan.version,
      taskRevision: 1,
      attemptID,
      nodeState: "failed",
      attemptState: "failed",
      oldArtifact,
      descendantCommit,
      targetBranch: "main",
      landingHead: baseCommit,
      reviewedBaseline: baseCommit,
      candidateTree: "d".repeat(40),
      inputFingerprint: "v2:seed",
      environmentIdentity: "g23-environment",
      reason: "Synthetic legacy adoption",
      combinedArtifact: descendantCommit,
    })
    const fingerprint = currentAdoptionInputFingerprint(runner, projectID, plan, adoption)
    db.query("UPDATE runner_adoptions SET input_fingerprint=? WHERE id=?").run(
      fingerprint,
      adoptionID,
    )
    return fingerprint
  })
  const leaseOwner = "g23-scheduler"
  const value = runner.claim(leaseOwner, now)!
  const fence = { owner: leaseOwner, value }
  const check = proposal.verification[0]!
  runner.setAdoptionState(adoptionID, "task-checks", null, fence)
  runner.setAdoptionWorkspace(adoptionID, "task", workspace, fence)
  runner.beginAdoptionCheck({
    adoptionID,
    phase: "task",
    checkID: check.id,
    check,
    workspace,
    artifact: descendantCommit,
    inputFingerprint,
    environmentIdentity: "g23-environment",
    receiptPath: `${workspace}/synthetic-receipt.json`,
    fence,
  })
  runner.completeAdoptionCheck(adoptionID, "task", check.id, { exitCode: 0 }, fence)
  stageReview(
    runner,
    {
      planID,
      scope: "task",
      taskID,
      taskIDs: [taskID],
      artifact: oldArtifact,
      targetID: null,
      targetBranch: "main",
      baselineHead: baseCommit,
      candidateHead: oldArtifact,
      checks: [{ id: check.id, scope: "task", taskID, command: check.command }],
      participants: [{ taskID, attemptID, artifact: oldArtifact, baseCommit }],
      architectSessionID: owner,
      reason: "Synthetic legacy review",
    },
    now,
  )
  await runner.transitionIndexes
}

try {
  const prepared = await prepareDatabase({
    dataDirectory,
    projectDirectory,
    projectID,
    options: {},
  })
  try {
    await populate(prepared.repository)
  } finally {
    prepared.close()
  }
  writeFileSync(
    join(import.meta.dir, "runner-generation-23.sqlite.gz"),
    Bun.gzipSync(readFileSync(join(dataDirectory, "tasks.sqlite"))),
  )
} finally {
  rmSync(dataDirectory, { recursive: true, force: true })
}
