import type { Database } from "bun:sqlite"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { commitResolves, gitRun, isAncestorAsync, isObjectID, treeOf } from "./git.ts"
import { planIs } from "../identity-read.ts"
import type { PlanRow, RunnerStore } from "../store.ts"
import { readPrDeliveryIn } from "../pr-delivery/store.ts"

export type TaskDeliveryLanding = {
  taskID: string
  targetID: string
  branch: string
  mergeCommit: string
  reviewedCommit: string
}

/** Match recorded task decisions to current verified deliveries by artifact, target and PR. */
export function taskDeliveryLandingsIn(
  db: Database,
  project: string,
  planID: string,
): TaskDeliveryLanding[] | undefined {
  const installed = db
    .query(
      "SELECT 1 WHERE EXISTS(SELECT 1 FROM sqlite_schema WHERE name='code_review_integration_target_tasks') AND EXISTS(SELECT 1 FROM sqlite_schema WHERE name='runner_pr_deliveries')",
    )
    .get()
  if (!installed) return undefined
  const planKey = planIs(db, "runner_transitions", "event", "node.plan_id")
  const taskLandings = db.query<
    TaskDeliveryLanding & { ordinal: number; recorded: number },
    [string, string, number]
  >(
    `SELECT node.ordinal,node.task_id AS taskID,target.target_id AS targetID,
       json_extract(delivery.observation_json,'$.containment.destinationBranch') AS branch,
       delivery.current_merge_commit AS mergeCommit,delivery.reviewed_head AS reviewedCommit,
       (node.state='accepted' AND delivery.state='merged' AND EXISTS (
         SELECT 1 FROM runner_transitions event WHERE ${planKey}
           AND event.task_id=node.task_id AND event.event='TASK_INTEGRATION_RECORDED'
           AND json_extract(event.payload,'$.artifact')=node.artifact
           AND json_extract(event.payload,'$.targetID')=delivery.target_id
           AND json_extract(event.payload,'$.mergedDelivery.scope')='task'
           AND json_extract(event.payload,'$.mergedDelivery.pullRequestID')=delivery.pull_request_id
       )) AS recorded
     FROM runner_nodes node
     JOIN runner_plans plan ON plan.id=node.plan_id
     LEFT JOIN code_review_integration_target_tasks target ON target.project_directory=plan.project_directory
       AND target.task_id=node.task_id
     LEFT JOIN runner_pr_deliveries delivery ON delivery.project_directory=target.project_directory
       AND delivery.target_id=target.target_id
     WHERE plan.project_directory=? AND plan.id=? AND plan.state='accepted'
       AND plan.artifact IS NOT NULL AND node.ordinal>?
     ORDER BY node.ordinal LIMIT 100`,
  )
  const result: TaskDeliveryLanding[] = []
  let after = -1
  for (;;) {
    const page = taskLandings.all(project, planID, after)
    for (const { ordinal, recorded, ...landing } of page) {
      if (
        !recorded ||
        !landing.branch ||
        !isObjectID(landing.mergeCommit) ||
        !isObjectID(landing.reviewedCommit)
      )
        return undefined
      result.push(landing)
      after = ordinal
    }
    if (page.length < 100) return result.length ? result : undefined
  }
}

export function planClosedByTaskDeliveries(
  store: RunnerStore,
  plan: Pick<PlanRow, "id" | "state">,
): boolean {
  return (
    plan.state === "accepted" &&
    store.read((db) => !!taskDeliveryLandingsIn(db, store.repository.projectDirectory, plan.id))
  )
}

export type AcceptedDeliveryArtifact = {
  planID: string
  taskID: string
  artifact: string
}

export type MergedDeliveryEvidence = {
  scope: "plan" | "task"
  targetID: string
  taskID: string
  pullRequestID: string
  pullRequestNumber: number
  pullRequestURL: string
  remote: string
  repository: string
  baseBranch: string
  baseRevision: string
  reviewedCommit: string
  mergedAt: string
  mergeCommit: string
  destinationBranch: string
  planArtifact?: string
  acceptedArtifacts: AcceptedDeliveryArtifact[]
}

function isOwnerTaskDelivery(evidence: MergedDeliveryEvidence): boolean {
  return (
    evidence.scope === "task" &&
    evidence.acceptedArtifacts.some(({ taskID }) => taskID === evidence.taskID)
  )
}

type PlanLanding = {
  scope: "plan"
  planID: string
  projectID: string
  artifact: string
  targetID: string
  targetBranch: string
}

type TaskLanding = {
  scope: "task"
  projectID: string
  targetID: string
  targetBranch: string
  acceptedArtifacts: AcceptedDeliveryArtifact[]
}

type MergedLanding = PlanLanding | TaskLanding
type MergedDeliveryPreflight = MergedLanding & { directory: string; targetHead: string }

type CurrentTargetBinding = Omit<MergedLandingContext, "acceptedArtifacts" | "planArtifact"> & {
  taskIDs: string[]
}

type MergedLandingContext = {
  remote: string
  repository: string
  branch: string
  baseBranch: string
  baseRevision: string
  ownerTaskID: string
  pullRequest: { id: string; number: number; url: string }
  reviewedHead: string
  acceptedArtifacts: AcceptedDeliveryArtifact[]
  planArtifact?: string
}

type VerifiedDelivery = {
  ownerTaskID: string
  pullRequest: { id: string; number: number; url: string }
  reviewedHead: string
  mergedAt: string
  mergeCommit: string
  destinationBranch: string
}

function acceptedPlanArtifactsIn(
  db: Database,
  planID: string,
): AcceptedDeliveryArtifact[] | undefined {
  const pageSize = 100
  const artifacts: AcceptedDeliveryArtifact[] = []
  let afterOrdinal = -1
  while (true) {
    const nodes = db
      .query<
        { ordinal: number; task_id: string; state: string; artifact: string | null },
        [string, number, number]
      >(
        `SELECT ordinal,task_id,state,artifact FROM runner_nodes
         WHERE plan_id=? AND ordinal>? ORDER BY ordinal LIMIT ?`,
      )
      .all(planID, afterOrdinal, pageSize)
    if (!nodes.length) break
    for (const node of nodes) {
      if (!["accepted", "incorporated"].includes(node.state) || !node.artifact) return undefined
      artifacts.push({ planID, taskID: node.task_id, artifact: node.artifact })
    }
    afterOrdinal = nodes.at(-1)!.ordinal
  }
  return artifacts.length ? artifacts : undefined
}

function acceptedTaskArtifactsIn(
  db: Database,
  artifacts: readonly AcceptedDeliveryArtifact[],
): AcceptedDeliveryArtifact[] | undefined {
  if (!artifacts.length || new Set(artifacts.map(({ taskID }) => taskID)).size !== artifacts.length)
    return undefined
  for (const artifact of artifacts) {
    const node = db
      .query<{ state: string; artifact: string | null }, [string, string]>(
        "SELECT state,artifact FROM runner_nodes WHERE plan_id=? AND task_id=?",
      )
      .get(artifact.planID, artifact.taskID)
    if (node?.state !== "accepted" || node.artifact !== artifact.artifact) return undefined
  }
  return [...artifacts]
}

function currentTargetBindingIn(
  db: Database,
  store: RunnerStore,
  input: MergedLanding,
): CurrentTargetBinding | undefined {
  const target = new CodeReviewIntegrationTargetStore(store.repository).targetIn(db, input.targetID)
  const identity = target?.target
  const pullRequest = identity?.pullRequest
  if (
    !target ||
    !identity ||
    identity.projectID !== input.projectID ||
    identity.branch !== input.targetBranch ||
    !identity.remote ||
    !identity.repository ||
    !identity.landingTaskID ||
    !isObjectID(target.observedHead) ||
    !pullRequest?.number ||
    !pullRequest.id ||
    !pullRequest.url
  )
    return undefined
  return {
    remote: identity.remote,
    repository: identity.repository,
    branch: identity.branch,
    baseBranch: identity.baseBranch,
    baseRevision: identity.baseRevision,
    ownerTaskID: identity.landingTaskID,
    taskIDs: identity.taskIDs,
    pullRequest: { id: pullRequest.id, number: pullRequest.number, url: pullRequest.url },
    reviewedHead: target.observedHead,
  }
}

function acceptedArtifactsForLandingIn(
  db: Database,
  store: RunnerStore,
  input: MergedLanding,
): AcceptedDeliveryArtifact[] | undefined {
  if (input.scope === "task") return acceptedTaskArtifactsIn(db, input.acceptedArtifacts)
  const plan = db
    .query<{ state: string; artifact: string | null }, [string, string]>(
      "SELECT state,artifact FROM runner_plans WHERE project_directory=? AND id=?",
    )
    .get(store.repository.projectDirectory, input.planID)
  if (
    !plan ||
    (plan.state !== "accepted" && plan.state !== "cleanup-blocked") ||
    plan.artifact !== input.artifact
  )
    return undefined
  return acceptedPlanArtifactsIn(db, input.planID)
}

function matchingLandingIn(
  db: Database,
  store: RunnerStore,
  input: MergedLanding,
): MergedLandingContext | undefined {
  const binding = currentTargetBindingIn(db, store, input)
  const acceptedArtifacts = acceptedArtifactsForLandingIn(db, store, input)
  if (
    !binding ||
    !acceptedArtifacts ||
    !binding.taskIDs.includes(binding.ownerTaskID) ||
    acceptedArtifacts.some(({ taskID }) => !binding.taskIDs.includes(taskID))
  )
    return undefined

  return {
    remote: binding.remote,
    repository: binding.repository,
    branch: binding.branch,
    baseBranch: binding.baseBranch,
    baseRevision: binding.baseRevision,
    ownerTaskID: binding.ownerTaskID,
    pullRequest: binding.pullRequest,
    reviewedHead: binding.reviewedHead,
    acceptedArtifacts,
    ...(input.scope === "plan" ? { planArtifact: input.artifact } : {}),
  }
}

function verifiedDeliveryIn(
  db: Database,
  store: RunnerStore,
  input: MergedLanding,
  landing: MergedLandingContext,
): VerifiedDelivery | undefined {
  const delivery = readPrDeliveryIn(db, store.repository.projectDirectory, input.targetID)
  const { pullRequest, reviewedHead, ownerTaskID } = landing
  if (
    !delivery ||
    delivery.state !== "merged" ||
    delivery.projectDirectory !== store.repository.projectDirectory ||
    delivery.targetID !== input.targetID ||
    delivery.taskID !== ownerTaskID ||
    delivery.remote !== landing.remote ||
    delivery.repository !== landing.repository ||
    delivery.branch !== landing.branch ||
    delivery.expectedBaseBranch !== landing.baseBranch ||
    delivery.expectedBaseRevision !== landing.baseRevision ||
    delivery.reviewedHead !== reviewedHead ||
    delivery.pullRequestID !== pullRequest.id ||
    delivery.pullRequestNumber !== pullRequest.number ||
    delivery.pullRequestURL !== pullRequest.url ||
    delivery.currentHead !== reviewedHead ||
    !delivery.currentMergedAt ||
    !isObjectID(delivery.currentMergeCommit)
  )
    return undefined
  const destinationBranch = verifiedDestination(delivery)
  if (!destinationBranch) return undefined

  return {
    ownerTaskID,
    pullRequest,
    reviewedHead,
    mergedAt: delivery.currentMergedAt,
    mergeCommit: delivery.currentMergeCommit,
    destinationBranch,
  }
}

function verifiedDestination(delivery: NonNullable<ReturnType<typeof readPrDeliveryIn>>) {
  // PR Delivery verified this destination when it settled the observation.
  // A later stack selection need not yield the same authority.
  const containment = delivery.observation?.containment
  if (
    containment?.status !== "checked" ||
    !containment.contained ||
    containment.mergeCommit !== delivery.currentMergeCommit
  )
    return undefined
  return containment.destinationBranch
}

function matchingMergedDeliveryIn(
  db: Database,
  store: RunnerStore,
  input: MergedLanding,
): MergedDeliveryEvidence | undefined {
  const landing = matchingLandingIn(db, store, input)
  if (!landing) return undefined
  const verified = verifiedDeliveryIn(db, store, input, landing)
  if (!verified) return undefined
  return {
    scope: input.scope,
    targetID: input.targetID,
    taskID: verified.ownerTaskID,
    pullRequestID: verified.pullRequest.id,
    pullRequestNumber: verified.pullRequest.number,
    pullRequestURL: verified.pullRequest.url,
    remote: landing.remote,
    repository: landing.repository,
    baseBranch: landing.baseBranch,
    baseRevision: landing.baseRevision,
    reviewedCommit: verified.reviewedHead,
    mergedAt: verified.mergedAt,
    mergeCommit: verified.mergeCommit,
    destinationBranch: verified.destinationBranch,
    ...(landing.planArtifact ? { planArtifact: landing.planArtifact } : {}),
    acceptedArtifacts: landing.acceptedArtifacts,
  }
}

async function verifiedMergedDelivery(
  store: RunnerStore,
  input: MergedLanding,
  directory: string,
): Promise<MergedDeliveryEvidence | undefined> {
  const evidence = store.repository.read((db) => matchingMergedDeliveryIn(db, store, input))
  if (!evidence) return undefined
  const contains = (commit: string, head: string) =>
    isAncestorAsync(directory, commit, head).catch(() => false)
  if (!(await commitResolves(directory, evidence.mergeCommit).catch(() => false))) return undefined
  if (!isOwnerTaskDelivery(evidence) && !(await reviewedHeadInMerge(directory, evidence, contains)))
    return undefined
  const artifacts = new Set([
    ...(evidence.planArtifact ? [evidence.planArtifact] : []),
    ...evidence.acceptedArtifacts.map(({ artifact }) => artifact),
  ])
  for (const artifact of artifacts)
    if (
      !(await contains(artifact, evidence.reviewedCommit)) &&
      !(await contains(artifact, evidence.mergeCommit))
    )
      return undefined
  return evidence
}

async function reviewedHeadInMerge(
  directory: string,
  evidence: MergedDeliveryEvidence,
  contains: (commit: string, head: string) => Promise<boolean>,
) {
  if (await contains(evidence.reviewedCommit, evidence.mergeCommit)) return true
  // GitHub supplies the PR identity. Reproduce the squash against its actual
  // destination parent; the recorded base pins authority, not the merge base.
  const parents = await gitRun(directory, ["show", "-s", "--format=%P", evidence.mergeCommit])
  const parent = parents.stdout
  if (parents.code !== 0 || !isObjectID(parent)) return false
  if (!(await contains(evidence.baseRevision, parent))) return false
  const expected = await gitRun(directory, [
    "merge-tree",
    "--write-tree",
    parent,
    evidence.reviewedCommit,
  ])
  return (
    expected.code === 0 &&
    isObjectID(expected.stdout) &&
    expected.stdout === (await treeOf(directory, evidence.mergeCommit))
  )
}

export function verifiedMergedPlanDeliveryIn(
  db: Database,
  store: RunnerStore,
  input: Omit<PlanLanding, "scope">,
): MergedDeliveryEvidence | undefined {
  return matchingMergedDeliveryIn(db, store, { ...input, scope: "plan" })
}

export function verifiedMergedTaskDeliveryIn(
  db: Database,
  store: RunnerStore,
  input: Omit<TaskLanding, "scope">,
): MergedDeliveryEvidence | undefined {
  return matchingMergedDeliveryIn(db, store, { ...input, scope: "task" })
}

export async function preflightMergedDelivery(
  store: RunnerStore,
  input: MergedDeliveryPreflight,
): Promise<MergedDeliveryEvidence | undefined> {
  const deliveryState = store.repository.read(
    (db) => readPrDeliveryIn(db, store.repository.projectDirectory, input.targetID)?.state,
  )
  if (deliveryState !== "merged") return undefined
  const { directory, targetHead, ...landing } = input
  const evidence = await verifiedMergedDelivery(store, landing, directory)
  if (evidence) {
    if (
      targetHead !== evidence.reviewedCommit &&
      !(await isAncestorAsync(directory, targetHead, evidence.mergeCommit).catch(() => false))
    )
      throw new Error("The integration target head is not contained in the verified PR merge")
    return evidence
  }
  throw new Error(
    landing.scope === "plan"
      ? "The verified merged PR does not contain this plan's current accepted artifacts"
      : "The verified merged PR does not contain these tasks' current accepted artifacts",
  )
}

export function sameMergedDeliveryEvidence(
  left: MergedDeliveryEvidence,
  right: MergedDeliveryEvidence,
): boolean {
  return (
    left.scope === right.scope &&
    left.targetID === right.targetID &&
    left.taskID === right.taskID &&
    left.pullRequestID === right.pullRequestID &&
    left.pullRequestNumber === right.pullRequestNumber &&
    left.pullRequestURL === right.pullRequestURL &&
    left.remote === right.remote &&
    left.repository === right.repository &&
    left.baseBranch === right.baseBranch &&
    left.baseRevision === right.baseRevision &&
    left.reviewedCommit === right.reviewedCommit &&
    left.mergedAt === right.mergedAt &&
    left.mergeCommit === right.mergeCommit &&
    left.destinationBranch === right.destinationBranch &&
    left.planArtifact === right.planArtifact &&
    JSON.stringify(left.acceptedArtifacts) === JSON.stringify(right.acceptedArtifacts)
  )
}
