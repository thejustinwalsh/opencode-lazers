import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import type { TaskRepository } from "../../storage.ts"
import {
  checkResourcesSettled,
  combineArtifacts,
  gitAsync,
  hasWindowsProcessTreeDescendants,
  processGroupExists,
  runCheck,
} from "../artifacts.ts"
import { checkSucceeded } from "../checks.ts"
import type { RunnerHost } from "../host.ts"
import { IntegrationReviewStore } from "../integration-review/store.ts"
import { canonicalProjectWorktreePath } from "../workspace-location.ts"
import type { PrDeliveryObservation, PrDeliveryRow } from "./store.ts"

export type RewriteSource = Pick<
  PrDeliveryRow,
  "remote" | "repository" | "branch" | "targetID" | "reviewedHead"
> & {
  pendingCommit?: string
}

export async function verifyRestackedChild(
  repository: TaskRepository,
  host: RunnerHost,
  row: RewriteSource,
  observation: PrDeliveryObservation,
  parent: string,
  signal: AbortSignal,
) {
  const directory = repository.projectDirectory
  const { head, baseRevision } = observation
  if (
    ![head, baseRevision, parent, row.reviewedHead, row.pendingCommit ?? head].every(
      (id) => id && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id),
    )
  )
    throw new Error("GitHub returned an incomplete commit identity")
  const remoteURL = await gitAsync(directory, ["remote", "get-url", "--", row.remote])
  if (githubRepositoryFromRemote(remoteURL) !== row.repository)
    throw new Error("The local remote no longer points to the task repository")
  await gitAsync(directory, [
    "fetch",
    "--no-tags",
    "--",
    row.remote,
    "refs/heads/" + row.branch,
    "refs/heads/" + observation.base,
  ])
  const tree = (id: string) => gitAsync(directory, ["rev-parse", "--verify", id + "^{tree}"])
  if ((await tree(row.reviewedHead)) !== (await tree(head)))
    throw new Error("The rewritten child has different files from the reviewed commit")
  for (const tip of [head, baseRevision!])
    await gitAsync(directory, ["merge-base", "--is-ancestor", parent, tip])
  if (row.pendingCommit)
    for (const tip of [head, baseRevision!])
      await gitAsync(directory, ["merge-base", "--is-ancestor", tip, row.pendingCommit])
  const candidate = await combineArtifacts(directory, baseRevision!, [head])
  const review = new IntegrationReviewStore(repository).landedForTarget(row.targetID)
  if (!review) throw new Error("The integration target has no landed mechanical check plan")
  signal.throwIfAborted()
  const requested = canonicalProjectWorktreePath(directory, "restack-" + crypto.randomUUID())
  repository.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_pr_check_workspaces(project_directory,target_id,workspace,candidate,reason,next_cleanup_at,verifier_pid) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        directory,
        row.targetID,
        requested,
        candidate,
        "Verification has not settled",
        Date.now() + 300_000,
        process.pid,
      ),
  )
  let workspace = requested
  let settled = true
  try {
    workspace = await host.worktree({ directory: requested, base: candidate })
    repository.atomic((db) =>
      db
        .query("UPDATE runner_pr_check_workspaces SET workspace=? WHERE workspace=?")
        .run(workspace, requested),
    )
    const assertCandidate = async () => {
      if (
        (await gitAsync(workspace, ["rev-parse", "HEAD"])) !== candidate ||
        (await gitAsync(workspace, ["status", "--porcelain", "--untracked-files=all"]))
      )
        throw new Error("The verification checkout changed at " + workspace)
    }
    await assertCandidate()
    const receipts = await mkdtemp(join(tmpdir(), "lazers-restack-"))
    try {
      for (const [index, check] of review.checks.entries()) {
        signal.throwIfAborted()
        settled = false
        repository.atomic((db) =>
          db
            .query("UPDATE runner_pr_check_workspaces SET check_pid=0 WHERE workspace=?")
            .run(workspace),
        )
        const result = await runCheck(
          workspace,
          candidate,
          check,
          join(receipts, index + ".json"),
          {
            signal,
            onSpawn: (pid) =>
              repository.atomic((db) =>
                db
                  .query("UPDATE runner_pr_check_workspaces SET check_pid=? WHERE workspace=?")
                  .run(pid, workspace),
              ),
          },
        )
        settled = checkResourcesSettled(result)
        if (!settled || !checkSucceeded(result))
          throw new Error(
            check.id +
              " failed: " +
              (result.stderr || result.stdout || result.stopCause || "exit " + result.exitCode),
          )
      }
      await assertCandidate()
    } finally {
      await rm(receipts, { recursive: true, force: true })
    }
  } finally {
    repository.atomic((db) =>
      db
        .query(
          "UPDATE runner_pr_check_workspaces SET verifier_pid=NULL,check_pid=CASE WHEN ? THEN NULL ELSE check_pid END,next_cleanup_at=?,reason=? WHERE workspace=?",
        )
        .run(
          Number(settled),
          Date.now(),
          settled ? null : "Waiting for the check process group to exit",
          workspace,
        ),
    )
  }
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    return false
  }
}

export async function cleanRestackWorkspace(
  repository: TaskRepository,
  host: RunnerHost,
  now: number,
) {
  const project = repository.projectDirectory
  const item = repository.atomic((db) =>
    db
      .query<
        {
          workspace: string
          candidate: string
          verifier_pid: number | null
          check_pid: number | null
        },
        [number, string, number]
      >(
        `UPDATE runner_pr_check_workspaces SET next_cleanup_at=? WHERE workspace=(
      SELECT workspace FROM runner_pr_check_workspaces WHERE project_directory=? AND next_cleanup_at<=?
      ORDER BY next_cleanup_at LIMIT 1) RETURNING workspace,candidate,verifier_pid,check_pid`,
      )
      .get(now + 300_000, project, now),
  )
  if (!item) return
  try {
    if (item.verifier_pid && processExists(item.verifier_pid))
      throw new Error("Restack verification is active")
    const listed = await host.worktrees()
    if (listed.includes(item.workspace)) {
      if (
        item.check_pid &&
        (process.platform === "win32"
          ? processExists(item.check_pid) ||
            (await hasWindowsProcessTreeDescendants(item.check_pid))
          : processGroupExists(item.check_pid))
      )
        throw new Error("The check process group is still active")
      if (item.check_pid === 0) {
        if (process.platform === "win32")
          throw new Error(
            "Untracked check activity requires confirming the checkout is idle before removal",
          )
        const open = await promisify(execFile)("lsof", ["-nP", "-t", "+D", item.workspace], {
          timeout: 10000,
        }).then(
          () => true,
          (error) => {
            if (error.code === 1 && !error.stderr?.trim() && !error.stdout?.trim()) return false
            throw error
          },
        )
        if (open) throw new Error("An active process still uses the verification checkout")
      }
      const observation = await host.observeWorktreeActivity?.(item.workspace)
      if (observation?.state !== "settled")
        throw new Error(observation?.reason ?? "Native activity unavailable")
      if (
        (await gitAsync(item.workspace, ["rev-parse", "HEAD"])) !== item.candidate ||
        (await gitAsync(item.workspace, ["status", "--porcelain", "--untracked-files=all"]))
      )
        throw new Error("Preserving changes in the verification checkout")
      await host.removeWorktree(item.workspace)
    } else if (existsSync(item.workspace)) {
      throw new Error("Existing verification checkout is absent from native inventory")
    }
    repository.atomic((db) =>
      db
        .query("DELETE FROM runner_pr_check_workspaces WHERE project_directory=? AND workspace=?")
        .run(project, item.workspace),
    )
  } catch (error) {
    repository.atomic((db) =>
      db
        .query(
          "UPDATE runner_pr_check_workspaces SET reason=? WHERE project_directory=? AND workspace=?",
        )
        .run(error instanceof Error ? error.message : String(error), project, item.workspace),
    )
  }
}
