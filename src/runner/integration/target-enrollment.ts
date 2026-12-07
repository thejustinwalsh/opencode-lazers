import type { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import type { GitObservations } from "../git-observations.ts"
import { PlanInput, type CommandInput } from "../schema.ts"
import { reviewedParentForTask } from "./stack-parent.ts"
import { localTargetRef } from "./target-ref.ts"

export function enrollmentRepository(obs: GitObservations, directory: string, remote: string) {
  const remoteNames = obs
    .git(directory, ["remote"])
    .split(/\r?\n/)
    .map((name) => name.trim())
  if (!remoteNames.includes(remote)) throw new Error("Selected Git remote is unavailable")
  const repository = githubRepositoryFromRemote(
    obs.git(directory, ["remote", "get-url", "--", remote]),
  )
  const pushURLs = obs
    .git(directory, ["remote", "get-url", "--push", "--all", "--", remote])
    .split(/\r?\n/)
    .map((url) => url.trim())
    .filter(Boolean)
  if (
    !repository ||
    pushURLs.length !== 1 ||
    githubRepositoryFromRemote(pushURLs[0]!) !== repository
  )
    throw new Error("Choose a Git remote with a single push URL for the intended PR repository")
  return repository
}

function usesPlannedParent(
  targets: CodeReviewIntegrationTargetStore,
  planBody: string,
  command: CommandInput,
  repository: string,
  branch: string,
): boolean {
  const parent = targets.targetByBranch(branch)?.target
  if (!parent?.landingTaskID || parent.repository !== repository) return false
  const plan = PlanInput.parse(JSON.parse(planBody))
  return (
    command.targetTaskIDs?.some(
      (taskID) => reviewedParentForTask(plan, taskID) === parent.landingTaskID,
    ) ?? false
  )
}

export function enrollmentBaseHead(input: {
  obs: GitObservations
  directory: string
  branch: string
  remote: string | undefined
  repository: string | undefined
  existing: boolean
  targets: CodeReviewIntegrationTargetStore
  planBody: string
  command: CommandInput
}): string {
  const { obs, directory, branch, remote, repository, existing, targets, planBody, command } = input
  // A planned stack can enroll before its parent is published. Only the
  // explicitly linked, same-repository parent supplies that local base.
  if (
    remote &&
    repository &&
    !existing &&
    !usesPlannedParent(targets, planBody, command, repository, branch)
  )
    return obs.remoteBranch(directory, remote, branch)
  return obs.git(directory, ["rev-parse", "--verify", `${localTargetRef(branch)}^{commit}`])
}
