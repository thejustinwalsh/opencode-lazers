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
  const workspace = await host.worktree({
    directory: canonicalProjectWorktreePath(directory, "restack-" + crypto.randomUUID()),
    base: candidate,
  })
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
    if (settled && (await host.observeWorktreeActivity?.(workspace))?.state === "settled")
      await host.removeWorktree(workspace)
  }
}
