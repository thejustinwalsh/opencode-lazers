import { sameObservedPullRequest } from "../../code-review/integrations/pr-identity.ts"
import { deliveryPullRequest, matchesPullRequestObservation } from "./identity.ts"
import { reviewDDL } from "./review-watch.ts"
import type { GithubReviewFacts } from "./github-review.ts"
import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import type { TaskRepository } from "../../storage.ts"
import { prDeliveryTransition, type PrDeliveryState } from "./machine.ts"
import { readSelectedStackForTargetIn } from "../stack-watch/store.ts"
import {
  cancelAutoMergeSubmissionIn,
  confirmAutoMergeIn,
  installAutoMergeAttentionSchema,
} from "./auto-merge-attention.ts"

const MAX_STACK_MEMBERS = 100

export type PrDeliveryMember = {
  number: number
  branch: string
  head: string
  base: string
  baseRevision?: string
  state: "OPEN" | "CLOSED" | "MERGED"
  draft?: boolean
  mergedAt: string | null
  mergeCommit?: string | null
}

export type PrDeliveryStack = {
  repository?: string
  number: number
  trunk: string
  trunkHead?: string
  members: readonly PrDeliveryMember[]
  authoritative?: boolean
}

export type PrDeliveryContainment =
  | { status: "not-required" }
  | {
      status: "not-checked"
      reason: "merged-pr-has-no-merge-commit" | "merged-pr-head-not-reviewed"
    }
  | {
      status: "checked"
      contained: boolean
      compareStatus: "ahead" | "behind" | "diverged" | "identical"
      aheadBy: number
      behindBy: number
      mergeCommit: string
      defaultBranch: string
      destinationBranch?: string
    }

export type PrDeliveryInput = {
  projectDirectory: string
  taskID: string
  targetID: string
  remote: string
  repository: string
  pullRequestID: string
  pullRequestNumber: number
  pullRequestURL: string
  branch: string
  baseBranch: string
  baseRevision: string
  reviewedHead: string
  now?: number
}

export type PrDeliveryObservation = {
  reviewProblem?: string
  review?: GithubReviewFacts
  repository: string
  pullRequestID?: string
  pullRequestNumber: number
  pullRequestURL?: string
  branch: string
  head: string
  base: string
  baseRevision?: string
  state: "OPEN" | "CLOSED" | "MERGED"
  draft?: boolean
  mergedAt: string | null
  mergeCommit?: string | null
  stack?: PrDeliveryStack
  stackStatus?: "stacked" | "standalone" | "gone"
  defaultBranch?: string
  landedParent?: {
    number: number
    branch: string
    destination: string
    mergedAt: string
    mergeCommit?: string
  }
  containment?: PrDeliveryContainment
  rewriteFailure?: { reason: string }
  authoritative?: boolean
  reason?: string
  nextWakeAt?: number | null
  now?: number
}

export type PrDeliveryRow = {
  id: string
  projectDirectory: string
  taskID: string
  targetID: string
  remote: string
  repository: string
  pullRequestID: string
  pullRequestNumber: number
  pullRequestURL: string
  branch: string
  destinationBaseBranch: string
  destinationBaseRevision: string
  expectedBaseBranch: string
  expectedBaseRevision: string
  reviewedHead: string
  state: PrDeliveryState
  stackStatus?: "stacked" | "standalone" | "gone"
  reason: string | null
  nextWakeAt: number | null
  currentStackNumber: number | null
  currentStackMembers: number[] | null
  currentBelowPullRequest: number | null
  currentAbovePullRequest: number | null
  lastStackNumber: number | null
  lastStackMembers: number[] | null
  lastBelowPullRequest: number | null
  lastAbovePullRequest: number | null
  currentBaseBranch: string | null
  currentBaseRevision: string | null
  currentHead: string | null
  currentMergedAt: string | null
  currentMergeCommit: string | null
  lastObservedAt: number | null
  leaseOwner?: string | null
  leaseExpiresAt?: number | null
  observation?: PrDeliveryObservation
  version: number
  createdAt: number
  updatedAt: number
}

export type PublicationAnchorAdvance = {
  publicationID: string
  expectedPublishedCommit: string
  reviewedCommit: string
}

type DeliverySQLRow = Omit<
  PrDeliveryRow,
  "currentStackMembers" | "lastStackMembers" | "observation"
> & {
  currentStackMembersJSON: string | null
  lastStackMembersJSON: string | null
  observationJSON: string | null
}

const deliveryDDL = `
  CREATE TABLE IF NOT EXISTS runner_pr_check_workspaces(
    project_directory TEXT NOT NULL, target_id TEXT NOT NULL, workspace TEXT PRIMARY KEY,
    candidate TEXT NOT NULL, next_cleanup_at INTEGER, reason TEXT
  );
  CREATE INDEX IF NOT EXISTS runner_pr_check_cleanup
    ON runner_pr_check_workspaces(project_directory,next_cleanup_at) WHERE next_cleanup_at IS NOT NULL;

  CREATE TABLE IF NOT EXISTS runner_pr_deliveries (
    id TEXT PRIMARY KEY,
    project_directory TEXT NOT NULL,
    task_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    remote TEXT NOT NULL,
    repository TEXT NOT NULL,
    pull_request_id TEXT NOT NULL,
    pull_request_number INTEGER NOT NULL,
    pull_request_url TEXT NOT NULL,
    branch TEXT NOT NULL,
    destination_base_branch TEXT NOT NULL,
    destination_base_revision TEXT NOT NULL,
    expected_base_branch TEXT NOT NULL,
    expected_base_revision TEXT NOT NULL,
    reviewed_head TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    next_wake_at INTEGER,
    current_stack_number INTEGER,
    current_stack_members_json TEXT,
    current_below_pull_request INTEGER,
    current_above_pull_request INTEGER,
    last_stack_number INTEGER,
    last_stack_members_json TEXT,
    last_below_pull_request INTEGER,
    last_above_pull_request INTEGER,
    current_base_branch TEXT,
    current_base_revision TEXT,
    current_head TEXT,
    current_merged_at TEXT,
    current_merge_commit TEXT,
    last_observed_at INTEGER,
    version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    observation_json TEXT,
    UNIQUE(project_directory,target_id)
  );
  CREATE INDEX IF NOT EXISTS runner_pr_deliveries_task
    ON runner_pr_deliveries(project_directory,task_id);
  CREATE INDEX IF NOT EXISTS runner_pr_deliveries_wake
    ON runner_pr_deliveries(project_directory,next_wake_at)
    WHERE next_wake_at IS NOT NULL;
`

function jsonNumbers(value: string | null): number[] | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return null
    const values = parsed.filter((item): item is number => Number.isSafeInteger(item))
    return values.length === parsed.length ? values : null
  } catch {
    return null
  }
}

function columns(): string {
  return `id,project_directory AS projectDirectory,task_id AS taskID,target_id AS targetID,
    remote,repository,pull_request_id AS pullRequestID,pull_request_number AS pullRequestNumber,
    pull_request_url AS pullRequestURL,branch,destination_base_branch AS destinationBaseBranch,
    destination_base_revision AS destinationBaseRevision,expected_base_branch AS expectedBaseBranch,
    expected_base_revision AS expectedBaseRevision,reviewed_head AS reviewedHead,state,reason,
    next_wake_at AS nextWakeAt,current_stack_number AS currentStackNumber,
    current_stack_members_json AS currentStackMembersJSON,
    current_below_pull_request AS currentBelowPullRequest,
    current_above_pull_request AS currentAbovePullRequest,last_stack_number AS lastStackNumber,
    last_stack_members_json AS lastStackMembersJSON,last_below_pull_request AS lastBelowPullRequest,
    last_above_pull_request AS lastAbovePullRequest,current_base_branch AS currentBaseBranch,
    current_base_revision AS currentBaseRevision,current_head AS currentHead,
    current_merged_at AS currentMergedAt,current_merge_commit AS currentMergeCommit,
    last_observed_at AS lastObservedAt,version,created_at AS createdAt,updated_at AS updatedAt,
    lease_owner AS leaseOwner,lease_expires_at AS leaseExpiresAt,observation_json AS observationJSON`
}

function rowFromSQL(row: DeliverySQLRow | null | undefined): PrDeliveryRow | undefined {
  if (!row) return undefined
  return {
    ...row,
    stackStatus:
      row.currentStackNumber !== null
        ? "stacked"
        : row.reason?.includes("stack no longer exists")
          ? "gone"
          : "standalone",
    currentStackMembers: jsonNumbers(row.currentStackMembersJSON),
    lastStackMembers: jsonNumbers(row.lastStackMembersJSON),
    ...(row.observationJSON
      ? { observation: JSON.parse(row.observationJSON) as PrDeliveryObservation }
      : {}),
  }
}

function rowIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
): PrDeliveryRow | undefined {
  const row = db
    .query<DeliverySQLRow, [string, string]>(
      `SELECT ${columns()} FROM runner_pr_deliveries
       WHERE project_directory=? AND target_id=? LIMIT 1`,
    )
    .get(projectDirectory, targetID)
  return rowFromSQL(row)
}

function assertFullRevision(value: string, label: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value))
    throw new Error(`${label} must be a full commit ID`)
}

function assertIdentity(row: PrDeliveryRow, input: PrDeliveryInput): void {
  const pairs: Array<[string, string, string]> = [
    ["task", row.taskID, input.taskID],
    ["remote", row.remote, input.remote],
    ["repository", row.repository, input.repository],
    ["pull request", String(row.pullRequestNumber), String(input.pullRequestNumber)],
    ["branch", row.branch, input.branch],
  ]
  const changed = pairs.find(([, actual, expected]) => actual !== expected)
  if (changed) throw new Error(`PR delivery target is already bound to a different ${changed[0]}`)
  if (
    !sameObservedPullRequest(deliveryPullRequest(row), deliveryPullRequest(input), row.repository)
  )
    throw new Error("PR delivery target has a different pull request identity")
  if (row.expectedBaseBranch !== input.baseBranch)
    throw new Error("PR delivery target has a different authorized destination")
}

function samePullRequestIdentity(
  value: string | null,
  row: PrDeliveryRow,
  observation: Pick<
    PrDeliveryObservation,
    "repository" | "pullRequestNumber" | "pullRequestID" | "pullRequestURL"
  >,
): boolean {
  if (!value) return false
  try {
    const pullRequest = JSON.parse(value) as {
      id?: unknown
      number?: unknown
      url?: unknown
    }
    const { id, number, url } = pullRequest
    if (typeof id !== "string" || typeof number !== "number" || typeof url !== "string")
      return false
    const target = { id, number, url }
    return (
      sameObservedPullRequest(deliveryPullRequest(row), target, row.repository) &&
      matchesPullRequestObservation(target, {
        ...observation,
        pullRequestURL: observation.pullRequestURL ?? row.pullRequestURL,
      })
    )
  } catch {
    return false
  }
}

type DeliveryTargetIdentity = {
  repository: string | null
  remote_name: string | null
  branch: string
  landing_task_id: string | null
  base_branch: string
  base_revision: string
  observed_head: string
  pull_request_json: string | null
}

function matchesDeliveryTarget(
  target: DeliveryTargetIdentity | null | undefined,
  row: PrDeliveryRow,
  expectedHead: string,
  observation: Parameters<typeof samePullRequestIdentity>[2],
): target is DeliveryTargetIdentity {
  return (
    !!target &&
    target.repository === row.repository &&
    target.remote_name === row.remote &&
    target.branch === row.branch &&
    target.landing_task_id === row.taskID &&
    target.observed_head === expectedHead &&
    samePullRequestIdentity(target.pull_request_json, row, observation)
  )
}

function deliveryTargetIn(db: Database, row: PrDeliveryRow) {
  return db
    .query<DeliveryTargetIdentity, [string, string]>(
      `SELECT repository,remote_name,branch,landing_task_id,base_branch,base_revision,observed_head,pull_request_json
       FROM code_review_integration_targets WHERE project_directory=? AND target_id=? LIMIT 1`,
    )
    .get(row.projectDirectory, row.targetID)
}

function selectedMergeMemberIn(db: Database, row: PrDeliveryRow) {
  const selected = readSelectedStackForTargetIn(db, row.projectDirectory, row.targetID)
  if (
    !selected ||
    selected.taskID !== row.taskID ||
    selected.pullRequestNumber !== row.pullRequestNumber ||
    selected.remote !== row.remote ||
    selected.repository !== row.repository
  )
    return
  const member = selected.members.find((entry) => entry.number === row.pullRequestNumber)
  if (
    member?.branch === row.branch &&
    member.head === row.reviewedHead &&
    (member.base === undefined || member.base === row.expectedBaseBranch)
  )
    return { trunk: selected.trunk, number: selected.stackNumber, base: member.base }
}

export function readMergeAuthorityIn(db: Database, row: PrDeliveryRow) {
  const target = deliveryTargetIn(db, row)
  if (
    !matchesDeliveryTarget(target, row, row.reviewedHead, {
      repository: row.repository,
      pullRequestNumber: row.pullRequestNumber,
      pullRequestURL: row.pullRequestURL,
      pullRequestID: row.pullRequestID,
    }) ||
    target.base_branch !== row.expectedBaseBranch ||
    target.base_revision !== row.expectedBaseRevision
  )
    return
  const selected = selectedMergeMemberIn(db, row)
  const below = row.currentBelowPullRequest ?? row.lastBelowPullRequest
  // A child may merge before GitHub retargets it. Until that parent lands,
  // containment in the child's reviewed base is not delivery to trunk.
  const mergeParent =
    !selected &&
    row.expectedBaseBranch === row.destinationBaseBranch &&
    below !== null &&
    row.observation?.defaultBranch !== row.expectedBaseBranch
      ? { number: below, branch: row.expectedBaseBranch }
      : undefined
  return {
    repository: row.repository,
    pullRequestNumber: row.pullRequestNumber,
    branch: row.branch,
    head: row.reviewedHead,
    destinationBranch: mergeParent ? undefined : (selected?.trunk ?? row.expectedBaseBranch),
    stackNumber: selected?.number,
    intermediateBase: selected ? selected.base : row.destinationBaseBranch,
    ...(mergeParent && { mergeParent }),
  }
}

function landedParentDestination(
  observation: PrDeliveryObservation,
  parent: { number: number; branch: string },
) {
  const landed = observation.landedParent
  const trunk = observation.defaultBranch
  if (
    trunk &&
    trunk !== parent.branch &&
    observation.base === parent.branch &&
    landed?.number === parent.number &&
    landed.branch === parent.branch &&
    landed.destination === trunk &&
    landed.mergedAt
  )
    return trunk
}

function mergeReachedDestination(observation: PrDeliveryObservation, destination: string) {
  const containment = observation.containment
  return (
    containment?.status === "checked" &&
    containment.contained &&
    containment.behindBy === 0 &&
    (containment.compareStatus === "ahead" || containment.compareStatus === "identical") &&
    containment.mergeCommit === observation.mergeCommit &&
    containment.destinationBranch === destination
  )
}

function verifiedMergeIn(db: Database, row: PrDeliveryRow, observation: PrDeliveryObservation) {
  if (
    observation.authoritative !== true ||
    observation.state !== "MERGED" ||
    !observation.mergedAt ||
    !observation.mergeCommit ||
    observation.head !== row.reviewedHead
  )
    return false
  const authority = readMergeAuthorityIn(db, row)
  if (!authority) return false
  const destination = authority.mergeParent
    ? landedParentDestination(observation, authority.mergeParent)
    : authority.destinationBranch
  if (!destination) return false
  const stack = observation.stack
  if (stack && stack.trunk !== destination) return false
  if (stack && authority.stackNumber !== undefined && stack.number !== authority.stackNumber)
    return false
  return (
    (observation.base === destination || observation.base === authority.intermediateBase) &&
    mergeReachedDestination(observation, destination)
  )
}

function observeAutoMergeAttentionIn(
  db: Database,
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  verifiedMergedContainment: boolean,
  now: number,
): void {
  if (
    observation.state === "OPEN" &&
    observation.review?.complete &&
    observation.review.head === observation.head &&
    observation.review.autoMergeEnabled === false
  )
    cancelAutoMergeSubmissionIn(db, row.projectDirectory, row.targetID, observation.head)
  if (!verifiedMergedContainment) return
  confirmAutoMergeIn(
    db,
    {
      projectDirectory: row.projectDirectory,
      targetID: row.targetID,
      repository: observation.repository,
      pullRequestNumber: observation.pullRequestNumber,
      pullRequestURL: observation.pullRequestURL ?? row.pullRequestURL,
      head: observation.head,
      mergedAt: observation.mergedAt,
      mergeCommit: observation.mergeCommit ?? null,
    },
    now,
  )
}

function unverifiedMergeReason(row: PrDeliveryRow, observation: PrDeliveryObservation) {
  if (observation.containment?.status === "checked" && !observation.containment.contained)
    return "Merged pull request is not contained by the authorized destination"
  if (observation.base !== row.expectedBaseBranch && observation.base !== row.destinationBaseBranch)
    return "Merged pull request targets an unauthorized destination"
  return "Merged pull request has no verified containment in the authorized destination"
}

function advancePublicationAnchorIn(
  db: Database,
  row: PrDeliveryRow,
  advance: PublicationAnchorAdvance,
  expectedTargetHead: string,
  observation: PrDeliveryObservation,
  now: number,
): boolean {
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_publications'").get()
  )
    return false
  const target = deliveryTargetIn(db, row)
  if (
    !matchesDeliveryTarget(target, row, expectedTargetHead, observation) ||
    target.base_branch !== observation.base ||
    !observation.baseRevision ||
    target.base_revision !== observation.baseRevision
  )
    return false
  return (
    db
      .query(
        `UPDATE runner_publications
         SET published_commit=?,base_branch=?,updated_at=?
         WHERE project_directory=? AND target_id=? AND task_id=? AND remote=? AND repository=?
           AND head_branch=? AND id=? AND published_commit=? AND reviewed_commit=?
           AND state IN ('queued','publishing','published')`,
      )
      .run(
        observation.head,
        observation.base,
        now,
        row.projectDirectory,
        row.targetID,
        row.taskID,
        row.remote,
        row.repository,
        row.branch,
        advance.publicationID,
        advance.expectedPublishedCommit,
        advance.reviewedCommit,
      ).changes === 1
  )
}

function advanceVerifiedPublicationAnchorIn(
  db: Database,
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  reviewedHead: string,
  verifiedRewrite: boolean,
  publicationAnchorAdvance: PublicationAnchorAdvance | undefined,
  actionable: string | undefined,
  now: number,
): boolean {
  if (actionable) return true
  if (publicationAnchorAdvance) {
    if (!verifiedRewrite || publicationAnchorAdvance.reviewedCommit !== row.reviewedHead)
      return false
    return advancePublicationAnchorIn(
      db,
      row,
      publicationAnchorAdvance,
      reviewedHead,
      observation,
      now,
    )
  }
  if (!verifiedRewrite || observation.head !== reviewedHead) return true
  if (
    !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_publications'").get()
  )
    return true
  const publication = db
    .query<{ id: string; reviewed_commit: string }, [string, string, string, string]>(
      `SELECT id,reviewed_commit FROM runner_publications
       WHERE project_directory=? AND target_id=? AND task_id=? AND published_commit=?
         AND state IN ('queued','publishing','published') LIMIT 1`,
    )
    .get(row.projectDirectory, row.targetID, row.taskID, row.reviewedHead)
  if (!publication) return true
  return advancePublicationAnchorIn(
    db,
    row,
    {
      publicationID: publication.id,
      expectedPublishedCommit: row.reviewedHead,
      reviewedCommit: publication.reviewed_commit,
    },
    reviewedHead,
    observation,
    now,
  )
}

function eventFor(observation: PrDeliveryObservation, stacked: boolean) {
  if (observation.state === "MERGED") return { type: "OBSERVED_MERGED" } as const
  if (observation.state === "CLOSED") return { type: "OBSERVED_CLOSED" } as const
  return stacked
    ? ({ type: "OBSERVED_STACKED" } as const)
    : ({ type: "OBSERVED_STANDALONE" } as const)
}

function checkedStack(
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
): {
  stack: PrDeliveryStack | undefined
  members: readonly PrDeliveryMember[]
  index: number
  validBase: boolean
  reason?: string
} {
  if (observation.stackStatus === "gone")
    return {
      stack: undefined,
      members: [],
      index: -1,
      validBase: false,
      reason: "The previously observed GitHub stack no longer exists",
    }
  const stack = observation.stack
  if (!stack) return { stack: undefined, members: [], index: -1, validBase: true }
  if (!stack.authoritative && observation.authoritative !== true)
    return {
      stack,
      members: stack.members,
      index: -1,
      validBase: false,
      reason: "Stack membership is not an authoritative remote observation",
    }
  if (stack.repository !== observation.repository)
    return {
      stack,
      members: stack.members,
      index: -1,
      validBase: false,
      reason: "Stack observation belongs to a different repository",
    }
  if (stack.members.length === 0 || stack.members.length > MAX_STACK_MEMBERS)
    return {
      stack,
      members: stack.members,
      index: -1,
      validBase: false,
      reason: "Stack membership is empty or exceeds the retained limit",
    }
  const index = stack.members.findIndex((member) => member.number === row.pullRequestNumber)
  if (index < 0)
    return {
      stack,
      members: stack.members,
      index,
      validBase: false,
      reason: `PR #${row.pullRequestNumber} is not in the authoritative stack membership`,
    }
  const member = stack.members[index]!
  if (member.branch !== row.branch || member.head !== row.reviewedHead)
    return {
      stack,
      members: stack.members,
      index,
      validBase: false,
      reason: `PR #${row.pullRequestNumber} no longer has the reviewed branch or head`,
    }
  const previous = stack.members[index - 1]
  const validBase = observation.base === stack.trunk || observation.base === previous?.branch
  return {
    stack,
    members: stack.members,
    index,
    validBase,
    ...(validBase ? {} : { reason: `PR #${row.pullRequestNumber} targets an unrelated base` }),
  }
}

function landedPrefixRetarget(
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  stackInfo: ReturnType<typeof checkedStack>,
) {
  const prefix = stackInfo.members.slice(0, Math.max(0, stackInfo.index))
  const parent = prefix.at(-1)
  const prior = observation.landedParent
  const priorVerified =
    !!prior &&
    prior.branch === row.expectedBaseBranch &&
    prior.destination === observation.base &&
    prior.number === (row.currentBelowPullRequest ?? row.lastBelowPullRequest) &&
    !!prior.mergedAt
  return (
    observation.state === "OPEN" &&
    observation.base !== row.expectedBaseBranch &&
    observation.base === (observation.defaultBranch ?? stackInfo.stack?.trunk) &&
    prefix.every((member) => member.state === "MERGED" && member.mergedAt) &&
    (parent?.branch === row.expectedBaseBranch || priorVerified) &&
    !!(observation.baseRevision ?? stackInfo.stack?.trunkHead)
  )
}

export function restackedParent(
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
): string | undefined {
  if (
    !observation.authoritative ||
    observation.repository !== row.repository ||
    observation.branch !== row.branch ||
    observation.head === row.reviewedHead ||
    !observation.baseRevision ||
    !matchesPullRequestObservation(deliveryPullRequest(row), observation) ||
    observation.base !== observation.defaultBranch
  )
    return
  const info = checkedStack({ ...row, reviewedHead: observation.head }, observation)
  if (
    info.reason ||
    !info.validBase ||
    (info.stack && info.stack.trunk !== observation.base) ||
    !landedPrefixRetarget(row, observation, info)
  )
    return
  const prior = row.currentBelowPullRequest ?? row.lastBelowPullRequest
  if (!prior) return
  const member = info.members[info.index - 1]
  if (member && (member.number !== prior || member.branch !== row.expectedBaseBranch)) return
  return (
    member?.mergeCommit ??
    (observation.landedParent?.number === prior ? observation.landedParent.mergeCommit : undefined)
  )
}

function isPublicationRewriteIdentity(
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  publicationAnchor: string,
): boolean {
  return (
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(publicationAnchor) &&
    observation.authoritative === true &&
    observation.repository === row.repository &&
    matchesPullRequestObservation(deliveryPullRequest(row), observation) &&
    observation.branch === row.branch &&
    observation.head !== publicationAnchor &&
    observation.state === "OPEN" &&
    !!observation.defaultBranch &&
    observation.base === observation.defaultBranch &&
    !!observation.baseRevision
  )
}

export function publicationRewriteParent(
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  publicationAnchor: string,
): { number: number; branch: string; commit: string } | undefined {
  if (!isPublicationRewriteIdentity(row, observation, publicationAnchor)) return
  const previous = row.currentBelowPullRequest ?? row.lastBelowPullRequest
  if (!previous) return
  const info = checkedStack({ ...row, reviewedHead: observation.head }, observation)
  const member = info.members[info.index - 1]
  // An observed parent outside the prefix is not a pruned parent.
  if (!member && info.members.some((entry) => entry.number === previous)) return
  const branch = member?.branch ?? observation.landedParent?.branch
  if (!branch) return
  if (!member?.mergeCommit && observation.landedParent?.branch !== branch) return
  const commit = restackedParent(
    { ...row, reviewedHead: publicationAnchor, expectedBaseBranch: branch },
    observation,
  )
  if (commit) return { number: previous, branch, commit }
}

function updateRow(
  db: Database,
  row: PrDeliveryRow,
  values: Record<string, unknown>,
  now: number,
): PrDeliveryRow {
  const assignments = Object.keys(values)
    .map((key) => `${key}=?`)
    .join(",")
  const args = [...Object.values(values), now, row.id, row.version] as Array<string | number | null>
  const result = db
    .query(
      `UPDATE runner_pr_deliveries SET ${assignments},version=version+1,updated_at=?
       WHERE id=? AND version=?`,
    )
    .run(...args)
  if (result.changes !== 1)
    throw new Error("PR delivery changed concurrently; re-read remote state")
  return rowIn(db, row.projectDirectory, row.targetID)!
}

export function installPrDeliverySchema(db: Database): void {
  db.exec(deliveryDDL)
  if (
    !db
      .query(
        "SELECT 1 FROM pragma_table_info('runner_pr_check_workspaces') WHERE name='verifier_pid'",
      )
      .get()
  ) {
    db.exec(`ALTER TABLE runner_pr_check_workspaces ADD COLUMN verifier_pid INTEGER;
      ALTER TABLE runner_pr_check_workspaces ADD COLUMN check_pid INTEGER;
      UPDATE runner_pr_check_workspaces SET next_cleanup_at=0,check_pid=0 WHERE next_cleanup_at IS NULL`)
  }
  db.exec(reviewDDL)
  installAutoMergeAttentionSchema(db)
  db.exec(`INSERT OR IGNORE INTO runner_pr_check_decisions(project_directory,target_id,action_id,action_json)
    SELECT project_directory,target_id,id,action_json FROM runner_pr_review_actions
    WHERE json_extract(action_json,'$.kind')='checkFailed'`)
  if (
    !db
      .query("SELECT 1 FROM pragma_table_info('runner_pr_review_actions') WHERE name='attempts'")
      .get()
  )
    db.exec("ALTER TABLE runner_pr_review_actions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
  if (
    !db
      .query("SELECT 1 FROM pragma_table_info('runner_pr_feedback_responses') WHERE name='outcome'")
      .get()
  )
    db.exec(`ALTER TABLE runner_pr_feedback_responses ADD COLUMN outcome TEXT;
      ALTER TABLE runner_pr_feedback_responses ADD COLUMN reply_url TEXT`)
  db.exec(`UPDATE runner_pr_deliveries SET next_wake_at=0,reason=coalesce(reason,'Refreshing queued GitHub reviewer feedback')
    WHERE state IN ('standalone','stacked') AND (project_directory,target_id) IN (
      SELECT project_directory,target_id FROM runner_pr_review_actions WHERE due_at IS NOT NULL AND json_extract(action_json,'$.kind')='feedback'
    )`)
  db.exec(`INSERT OR IGNORE INTO runner_pr_feedback_responses(project_directory,target_id,repository,pr,item,version)
    SELECT d.project_directory,d.target_id,d.repository,d.pr,j.key,j.value FROM runner_pr_comment_decisions d,json_each(d.items) j
     WHERE d.decision='skip' OR d.architect_response IS NOT NULL;
    INSERT OR IGNORE INTO runner_pr_feedback_responses(project_directory,target_id,repository,pr,item,version)
    SELECT d.project_directory,d.target_id,d.repository,d.pull_request_number,j.key,j.value FROM runner_pr_review_watches w
     JOIN runner_pr_deliveries d USING(project_directory,target_id),json_each(w.snapshot,'$.acknowledged') j`)
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='code_review_integration_targets'").get())
    return
  db.exec(`
    INSERT OR IGNORE INTO runner_pr_deliveries(
      id,project_directory,task_id,target_id,remote,repository,pull_request_id,pull_request_number,pull_request_url,
      branch,destination_base_branch,destination_base_revision,expected_base_branch,expected_base_revision,
      reviewed_head,state,next_wake_at,created_at,updated_at)
    SELECT lower(hex(randomblob(16))),t.project_directory,
      coalesce(t.landing_task_id,(SELECT m.task_id FROM code_review_integration_target_tasks m
        WHERE m.project_directory=t.project_directory AND m.target_id=t.target_id ORDER BY m.ordinal,m.task_id LIMIT 1)),
      t.target_id,t.remote_name,t.repository,json_extract(t.pull_request_json,'$.id'),
      json_extract(t.pull_request_json,'$.number'),json_extract(t.pull_request_json,'$.url'),
      t.branch,t.base_branch,t.base_revision,t.base_branch,t.base_revision,t.observed_head,'bound',0,t.created_at,t.updated_at
    FROM code_review_integration_targets t
    WHERE t.remote_name IS NOT NULL AND t.repository IS NOT NULL AND json_valid(t.pull_request_json)
      AND json_type(t.pull_request_json,'$.number')='integer'
  `)
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='runner_stack_watch_targets'").get()) return
  db.exec(`
    WITH members AS (
      SELECT m.watch_id,m.pull_request_number,
        lag(m.pull_request_number) OVER ordered AS below,lead(m.pull_request_number) OVER ordered AS above,
        json_group_array(m.pull_request_number) OVER (ordered ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS numbers
      FROM runner_stack_watch_members m WINDOW ordered AS (PARTITION BY m.watch_id ORDER BY m.rowid)
    )
    UPDATE runner_pr_deliveries AS d SET current_stack_number=w.stack_number,
      current_stack_members_json=CASE WHEN json_array_length(m.numbers)<=100 THEN m.numbers END,current_below_pull_request=m.below,current_above_pull_request=m.above
    FROM runner_stack_watch_targets t JOIN runner_stack_watches w ON w.id=t.watch_id
    LEFT JOIN members m ON m.watch_id=t.watch_id AND m.pull_request_number=t.pull_request_number
    WHERE d.project_directory=w.project_directory AND d.repository=w.repository AND d.target_id=t.target_id
      AND d.pull_request_number=t.pull_request_number AND d.state='bound' AND d.last_observed_at IS NULL
  `)
}

export function installPrDelivery(repository: TaskRepository): void {
  const schema = schemaModules["runner-pr-delivery"]
  repository.installSchema(
    "runner-pr-delivery",
    schema.generation,
    schema.tables,
    installPrDeliverySchema,
  )
}

export class PrDeliveryStore {
  constructor(readonly repository: TaskRepository) {}

  bind(input: PrDeliveryInput): PrDeliveryRow {
    assertFullRevision(input.baseRevision, "Base revision")
    assertFullRevision(input.reviewedHead, "Reviewed head")
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1)
      throw new Error("Pull request number must be positive")
    const now = input.now ?? Date.now()
    return this.repository.atomic((db) => {
      const existing = rowIn(db, input.projectDirectory, input.targetID)
      if (existing) {
        assertIdentity(existing, input)
        if (
          existing.reviewedHead === input.reviewedHead &&
          existing.expectedBaseBranch === input.baseBranch &&
          existing.expectedBaseRevision === input.baseRevision
        ) {
          if (
            existing.pullRequestID === input.pullRequestID &&
            existing.pullRequestURL === input.pullRequestURL
          )
            return existing
          return updateRow(
            db,
            existing,
            {
              pull_request_id: input.pullRequestID,
              pull_request_url: input.pullRequestURL,
            },
            now,
          )
        }
        const nextState =
          existing.reviewedHead === input.reviewedHead
            ? existing.state
            : existing.state === "bound"
              ? "bound"
              : prDeliveryTransition(existing.state, { type: "REBIND" })
        return updateRow(
          db,
          existing,
          {
            task_id: input.taskID,
            remote: input.remote,
            repository: input.repository,
            pull_request_id: input.pullRequestID,
            pull_request_number: input.pullRequestNumber,
            pull_request_url: input.pullRequestURL,
            branch: input.branch,
            expected_base_branch: input.baseBranch,
            expected_base_revision: input.baseRevision,
            reviewed_head: input.reviewedHead,
            state: nextState,
            reason: null,
            next_wake_at: now,
          },
          now,
        )
      }
      const id = randomUUID()
      db.query(
        `INSERT INTO runner_pr_deliveries(
          id,project_directory,task_id,target_id,remote,repository,pull_request_id,pull_request_number,
          pull_request_url,branch,destination_base_branch,destination_base_revision,expected_base_branch,
          expected_base_revision,reviewed_head,state,reason,next_wake_at,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        input.projectDirectory,
        input.taskID,
        input.targetID,
        input.remote,
        input.repository,
        input.pullRequestID,
        input.pullRequestNumber,
        input.pullRequestURL,
        input.branch,
        input.baseBranch,
        input.baseRevision,
        input.baseBranch,
        input.baseRevision,
        input.reviewedHead,
        "bound",
        null,
        now,
        now,
        now,
      )
      return rowIn(db, input.projectDirectory, input.targetID)!
    })
  }

  read(projectDirectory: string, targetID: string): PrDeliveryRow | undefined {
    return this.repository.read((db) => rowIn(db, projectDirectory, targetID))
  }

  replanIn(
    db: Database,
    projectDirectory: string,
    input: {
      targetID: string
      expectedHead: string
      baseBranch: string
      baseRevision: string
      now?: number
    },
  ): PrDeliveryRow {
    const row = rowIn(db, projectDirectory, input.targetID)
    if (!row) throw new Error("PR delivery target is not bound")
    if (row.reviewedHead !== input.expectedHead)
      throw new Error("PR delivery reviewed head changed; re-inspect before replanning")
    assertFullRevision(input.baseRevision, "Replanned base revision")
    if (row.currentHead && row.currentHead !== input.expectedHead)
      throw new Error("PR delivery head changed; re-inspect before replanning")
    return updateRow(
      db,
      row,
      {
        destination_base_branch: input.baseBranch,
        destination_base_revision: input.baseRevision,
        expected_base_branch: input.baseBranch,
        expected_base_revision: input.baseRevision,
        state: prDeliveryTransition(row.state, { type: "RECONCILE" }),
        reason: "PR base was explicitly replanned; remote acceptance is required before merge",
        next_wake_at: input.now ?? Date.now(),
      },
      input.now ?? Date.now(),
    )
  }

  rowsForTask(projectDirectory: string, taskID: string): PrDeliveryRow[] {
    return this.repository.read((db) =>
      db
        .query<DeliverySQLRow, [string, string]>(
          `SELECT ${columns()} FROM runner_pr_deliveries
         WHERE project_directory=? AND task_id=? ORDER BY target_id LIMIT 100`,
        )
        .all(projectDirectory, taskID)
        .map(rowFromSQL)
        .filter((row): row is PrDeliveryRow => !!row),
    )
  }

  observe(
    projectDirectory: string,
    targetID: string,
    observation: PrDeliveryObservation,
    expectedVersion?: number,
    verifiedRewrite = false,
    publicationAnchorAdvance?: PublicationAnchorAdvance,
    leaseOwner?: string,
  ): PrDeliveryRow {
    const now = observation.now ?? Date.now()
    return this.repository.atomic((db) => {
      const row = rowIn(db, projectDirectory, targetID)
      if (!row) throw new Error("PR delivery target is not bound")
      if (expectedVersion !== undefined && row.version !== expectedVersion)
        throw new Error("A newer task reconciliation superseded this GitHub observation")
      if (
        leaseOwner !== undefined &&
        (row.leaseOwner !== leaseOwner || (row.leaseExpiresAt ?? 0) <= now)
      )
        throw new Error("The PR reconciliation lease expired before recording the observation")
      const identityError =
        observation.repository !== row.repository
          ? "Remote observation belongs to a different repository"
          : !matchesPullRequestObservation(deliveryPullRequest(row), {
                ...observation,
                pullRequestURL: observation.pullRequestURL ?? row.pullRequestURL,
              })
            ? "Remote observation belongs to a different pull request"
            : observation.branch !== row.branch
              ? "Remote observation belongs to a different branch"
              : undefined
      const rewrite = verifiedRewrite && !!restackedParent(row, observation)
      const reviewedHead = rewrite ? observation.head : row.reviewedHead
      const publicationRecovery =
        !!publicationAnchorAdvance &&
        publicationAnchorAdvance.reviewedCommit === row.reviewedHead &&
        publicationAnchorAdvance.expectedPublishedCommit !== observation.head
      const stackInfo = checkedStack(
        {
          ...row,
          reviewedHead: publicationRecovery ? observation.head : reviewedHead,
        },
        observation,
      )
      const sameReviewedHead = observation.head === reviewedHead
      const headMatchesDelivery = sameReviewedHead || publicationRecovery
      const canSyncBase = stackInfo.validBase && headMatchesDelivery && !identityError
      const verifiedMergedContainment = verifiedMergeIn(db, row, observation)
      observeAutoMergeAttentionIn(db, row, observation, verifiedMergedContainment, now)
      let actionable =
        identityError ??
        observation.rewriteFailure?.reason ??
        stackInfo.reason ??
        (!headMatchesDelivery
          ? "Remote pull request head differs from the reviewed head"
          : undefined)
      if (
        verifiedMergedContainment &&
        stackInfo.reason === "The previously observed GitHub stack no longer exists"
      )
        actionable =
          identityError ??
          (!headMatchesDelivery
            ? "Remote pull request head differs from the reviewed head"
            : undefined)
      if (!actionable && observation.state === "MERGED" && !verifiedMergedContainment)
        actionable = unverifiedMergeReason(row, observation)
      if (
        stackInfo.stack &&
        observation.defaultBranch &&
        !verifiedMergedContainment &&
        stackInfo.stack.trunk !== observation.defaultBranch
      )
        actionable ??= `Stack trunk ${stackInfo.stack.trunk} differs from repository default ${observation.defaultBranch}. Review the destination.`
      const verifiedRetarget = landedPrefixRetarget(row, observation, stackInfo)
      if (
        observation.state === "OPEN" &&
        observation.base !== row.expectedBaseBranch &&
        !verifiedRetarget
      )
        actionable ??= `Review the changed base ${observation.base} before adopting it for PR #${row.pullRequestNumber}.`
      let syncBase = canSyncBase && !actionable && !!verifiedRetarget
      if (syncBase && observation.base !== row.expectedBaseBranch) {
        const targetExists = db
          .query(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='code_review_integration_targets'",
          )
          .get()
        if (targetExists) {
          const target = deliveryTargetIn(db, row)
          if (!matchesDeliveryTarget(target, row, row.reviewedHead, observation)) {
            syncBase = false
            actionable ??=
              "The integration target or pull request identity changed; re-inspect and replan its destination"
          } else if (
            target.base_branch !== row.expectedBaseBranch ||
            target.base_revision !== row.expectedBaseRevision
          ) {
            syncBase = false
            actionable ??= "The integration target base changed outside the reviewed stack"
          } else {
            const changed = db
              .query(
                `UPDATE code_review_integration_targets
                 SET base_branch=?,base_revision=?,observed_head=?,updated_at=?
                 WHERE project_directory=? AND target_id=? AND repository=?
                   AND observed_head=? AND base_branch=? AND base_revision=?`,
              )
              .run(
                observation.base,
                observation.baseRevision ?? stackInfo.stack?.trunkHead ?? row.expectedBaseRevision,
                reviewedHead,
                now,
                projectDirectory,
                targetID,
                row.repository,
                row.reviewedHead,
                row.expectedBaseBranch,
                row.expectedBaseRevision,
              )
            if (changed.changes !== 1) {
              syncBase = false
              actionable ??= "The integration target changed during stack reconciliation"
            } else if (
              db
                .query(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_publications'",
                )
                .get()
            ) {
              db.query(
                `UPDATE runner_publications SET base_branch=?,updated_at=?
                 WHERE project_directory=? AND target_id=? AND task_id=? AND remote=? AND repository=?
                   AND head_branch=? AND state IN ('queued','publishing')`,
              ).run(
                observation.base,
                now,
                projectDirectory,
                targetID,
                row.taskID,
                row.remote,
                row.repository,
                row.branch,
              )
            }
          }
        }
      }
      const publicationAnchorHeld = advanceVerifiedPublicationAnchorIn(
        db,
        row,
        observation,
        reviewedHead,
        verifiedRewrite,
        publicationAnchorAdvance,
        actionable,
        now,
      )
      if (!publicationAnchorHeld)
        actionable ??=
          "The publication anchor or reviewed target changed during rewrite verification"
      const stacked =
        !!stackInfo.stack &&
        stackInfo.index >= 0 &&
        !stackInfo.reason &&
        headMatchesDelivery &&
        !identityError
      const event = actionable ? ({ type: "RECONCILE" } as const) : eventFor(observation, stacked)
      const state = prDeliveryTransition(row.state, event)
      const numbers = stackInfo.members.map((member) => member.number)
      const previous =
        stackInfo.index > 0 ? (stackInfo.members[stackInfo.index - 1]?.number ?? null) : null
      const next =
        stackInfo.index >= 0 ? (stackInfo.members[stackInfo.index + 1]?.number ?? null) : null
      const currentStack = stackInfo.stack && stackInfo.index >= 0 ? stackInfo.stack.number : null
      const preserveStack = row.currentStackMembers ?? row.lastStackMembers
      const stackChanged =
        currentStack !== null &&
        (row.currentStackNumber !== currentStack ||
          JSON.stringify(row.currentStackMembers ?? []) !== JSON.stringify(numbers) ||
          row.currentBelowPullRequest !== previous ||
          row.currentAbovePullRequest !== next)
      const lastStackNumber = currentStack
        ? stackChanged && row.currentStackNumber !== null
          ? row.currentStackNumber
          : row.lastStackNumber
        : (row.currentStackNumber ?? row.lastStackNumber)
      const lastStackMembers = currentStack
        ? stackChanged && row.currentStackMembers
          ? row.currentStackMembers
          : row.lastStackMembers
        : preserveStack
      const lastBelow = currentStack
        ? stackChanged && row.currentStackNumber !== null
          ? row.currentBelowPullRequest
          : row.lastBelowPullRequest
        : (row.currentBelowPullRequest ?? row.lastBelowPullRequest)
      const lastAbove = currentStack
        ? stackChanged && row.currentStackNumber !== null
          ? row.currentAbovePullRequest
          : row.lastAbovePullRequest
        : (row.currentAbovePullRequest ?? row.lastAbovePullRequest)
      return updateRow(
        db,
        row,
        {
          state,
          reason: actionable ?? observation.reason ?? null,
          next_wake_at: state === "merged" ? null : (observation.nextWakeAt ?? now + 60_000),
          current_stack_number: currentStack,
          current_stack_members_json: currentStack
            ? JSON.stringify(numbers.slice(0, MAX_STACK_MEMBERS))
            : null,
          current_below_pull_request: currentStack ? previous : null,
          current_above_pull_request: currentStack ? next : null,
          last_stack_number: lastStackNumber,
          last_stack_members_json: lastStackMembers
            ? JSON.stringify(lastStackMembers.slice(0, MAX_STACK_MEMBERS))
            : null,
          last_below_pull_request: lastBelow,
          last_above_pull_request: lastAbove,
          reviewed_head: syncBase ? reviewedHead : row.reviewedHead,
          expected_base_branch: syncBase ? observation.base : row.expectedBaseBranch,
          expected_base_revision: syncBase
            ? (observation.baseRevision ?? stackInfo.stack?.trunkHead ?? row.expectedBaseRevision)
            : row.expectedBaseRevision,
          current_base_branch: observation.base,
          current_base_revision: observation.baseRevision ?? null,
          current_head: observation.head,
          current_merged_at: observation.mergedAt,
          current_merge_commit: observation.mergeCommit ?? null,
          last_observed_at: now,
          observation_json: JSON.stringify({ ...observation, review: undefined }),
        },
        now,
      )
    })
  }
}

export function readPrDeliveryIn(
  db: Database,
  projectDirectory: string,
  targetID: string,
): PrDeliveryRow | undefined {
  if (
    !db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runner_pr_deliveries'")
      .get()
  )
    return undefined
  return rowIn(db, projectDirectory, targetID)
}
