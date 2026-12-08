import type { Database } from "bun:sqlite"
import type { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { githubRepositoryFromRemote } from "../../projects/github-remote.ts"
import type { GitObservations } from "../git-observations.ts"
import { readPrDeliveryIn } from "../pr-delivery/store.ts"
import { PlanInput, type CommandInput } from "../schema.ts"
import { reviewedParentForTask } from "./stack-parent.ts"
import { localTargetRef } from "./target-ref.ts"

type IntegrationParent = NonNullable<
  ReturnType<CodeReviewIntegrationTargetStore["targetByBranch"]>
>["target"]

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

function linkedParent(
  targets: CodeReviewIntegrationTargetStore,
  planBody: string,
  command: CommandInput,
  repository: string,
  branch: string,
): IntegrationParent | undefined {
  const parent = targets.targetByBranch(branch)?.target
  if (!parent?.landingTaskID || parent.repository !== repository) return undefined
  const plan = PlanInput.parse(JSON.parse(planBody))
  const linked = command.targetTaskIDs?.some(
    (taskID) => reviewedParentForTask(plan, taskID) === parent.landingTaskID,
  )
  return linked ? parent : undefined
}

function parentIsPublished(
  db: Database,
  projectDirectory: string,
  parent: NonNullable<ReturnType<typeof linkedParent>>,
): boolean {
  return (
    parent.pullRequest?.number != null ||
    readPrDeliveryIn(db, projectDirectory, parent.id) !== undefined
  )
}

export function enrollmentBaseHead(input: {
  db: Database
  projectDirectory: string
  obs: GitObservations
  directory: string
  branch: string
  remote: string | undefined
  repository: string | undefined
  existing: boolean
  targets: CodeReviewIntegrationTargetStore
  planBody: string
  command: CommandInput
}): { head: string; remote?: string } {
  const {
    db,
    projectDirectory,
    obs,
    directory,
    branch,
    remote,
    repository,
    existing,
    targets,
    planBody,
    command,
  } = input
  const parent =
    repository && !existing
      ? linkedParent(targets, planBody, command, repository, branch)
      : undefined
  // A linked parent stays local until it has a published PR. Once published,
  // always read its live remote ref; a missing ref must not fall back locally.
  if (
    remote &&
    repository &&
    !existing &&
    (!parent || parentIsPublished(db, projectDirectory, parent))
  )
    return { head: obs.remoteBranch(directory, remote, branch), remote }
  return {
    head: obs.git(directory, ["rev-parse", "--verify", `${localTargetRef(branch)}^{commit}`]),
  }
}
