import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import type { TaskRepository } from "../../storage.ts"
import { checkResourcesSettled, combineArtifacts, gitAsync, runCheck } from "../artifacts.ts"
import { checkSucceeded } from "../checks.ts"
import type { RunnerHost } from "../host.ts"
import { IntegrationReviewStore } from "../integration-review/store.ts"
import { canonicalProjectWorktreePath } from "../workspace-location.ts"
import type { PrDeliveryObservation, PrDeliveryRow } from "./store.ts"

export async function verifyRestackedChild(
  repository: TaskRepository,
  host: RunnerHost,
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  parent: string,
  signal: AbortSignal,
) {
  const directory = repository.projectDirectory
  const { head, baseRevision } = observation
  if (
    ![head, baseRevision, parent, row.reviewedHead].every(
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
  const candidate = await combineArtifacts(directory, baseRevision!, [head])
  const review = new IntegrationReviewStore(repository).landedForTarget(row.targetID)
  if (!review) throw new Error("The integration target has no landed mechanical check plan")
  signal.throwIfAborted()
  const requested = canonicalProjectWorktreePath(directory, "restack-" + crypto.randomUUID())
  repository.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_pr_check_workspaces(project_directory,target_id,workspace,candidate,reason) VALUES(?,?,?,?,?)",
      )
      .run(directory, row.targetID, requested, candidate, "Verification has not settled"),
  )
  const workspace = await host.worktree({ directory: requested, base: candidate })
  repository.atomic((db) =>
    db
      .query("UPDATE runner_pr_check_workspaces SET workspace=? WHERE workspace=?")
      .run(workspace, requested),
  )
  let settled = true
  const assertCandidate = async () => {
    if (
      (await gitAsync(workspace, ["rev-parse", "HEAD"])) !== candidate ||
      (await gitAsync(workspace, ["status", "--porcelain", "--untracked-files=all"]))
    )
      throw new Error("The verification checkout changed at " + workspace)
  }
  try {
    await assertCandidate()
    const receipts = await mkdtemp(join(tmpdir(), "lazers-restack-"))
    try {
      for (const [index, check] of review.checks.entries()) {
        signal.throwIfAborted()
        settled = false
        const result = await runCheck(
          workspace,
          candidate,
          check,
          join(receipts, index + ".json"),
          { signal },
        )
        settled = checkResourcesSettled(result)
        if (!settled || !checkSucceeded(result))
          throw new Error(
            check.id +
              " failed: " +
              (
                result.stderr ||
                result.stdout ||
                result.stopCause ||
                "exit " + result.exitCode
              ).slice(-1500),
          )
      }
      await assertCandidate()
    } finally {
      await rm(receipts, { recursive: true, force: true })
    }
  } finally {
    if (settled)
      repository.atomic((db) =>
        db
          .query(
            "UPDATE runner_pr_check_workspaces SET next_cleanup_at=?,reason=NULL WHERE workspace=?",
          )
          .run(Date.now(), workspace),
      )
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
      .query<{ workspace: string; candidate: string }, [number, string, number]>(
        `UPDATE runner_pr_check_workspaces SET next_cleanup_at=? WHERE workspace=(
      SELECT workspace FROM runner_pr_check_workspaces WHERE project_directory=? AND next_cleanup_at<=?
      ORDER BY next_cleanup_at LIMIT 1) RETURNING workspace,candidate`,
      )
      .get(now + 300_000, project, now),
  )
  if (!item) return
  try {
    const listed = await host.worktrees()
    if (listed.includes(item.workspace)) {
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
