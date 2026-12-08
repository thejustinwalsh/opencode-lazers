import type { Database } from "bun:sqlite"
import {
  CodeReviewIntegrationTargetStore,
  type StoredIntegrationTarget,
} from "../../code-review/integrations/target-store.ts"
import { sameObservedPullRequest } from "../../code-review/integrations/pr-identity.ts"
import { repositoryReviewIn } from "../../projects/settings.ts"
import { readPublicationRowIn } from "../publication/store.ts"
import { deliveryPullRequest, matchesPullRequestObservation } from "./identity.ts"
import { readPrDeliveryIn, type PrDeliveryObservation, type PrDeliveryRow } from "./store.ts"

function hasOutstandingSpecialistIn(db: Database, row: PrDeliveryRow): boolean {
  const schema = db
    .query<{ tables: number }, []>(
      `SELECT count(*) AS tables FROM sqlite_master
       WHERE type='table' AND name IN ('runner_pr_check_decisions','runner_plans','runner_nodes')`,
    )
    .get()
  if (schema?.tables !== 3) return false
  return Boolean(
    db
      .query(
        `SELECT 1 FROM runner_pr_check_decisions d
         JOIN runner_plans p
           ON p.id=json_extract(d.response,'$.planID')
          AND p.project_directory=d.project_directory
         JOIN runner_nodes n
           ON n.plan_id=p.id
          AND n.task_id=json_extract(d.response,'$.specialistTaskID')
         WHERE d.project_directory=? AND d.target_id=?
           AND d.action_id=json_extract(d.action_json,'$.id')
           AND json_extract(d.action_json,'$.kind')='checkFailed'
           AND json_extract(d.action_json,'$.targetID')=d.target_id
           AND json_extract(d.action_json,'$.taskID')=?3
           AND json_extract(d.action_json,'$.pullRequestNumber')=?
           AND json_extract(d.response,'$.actionID')=d.action_id
           AND json_extract(d.response,'$.taskID')=?3
           AND json_extract(d.response,'$.outcome') IN ('request-audit','request-verification')
           AND json_extract(d.response,'$.commit')=?
           AND p.state NOT IN ('cleaning','cleanup-blocked','integrated','cancelled','failed','exhausted')
           AND n.state NOT IN ('failed','cancelled','exhausted','incorporated')
         LIMIT 1`,
      )
      .get(row.projectDirectory, row.targetID, row.taskID, row.pullRequestNumber, row.reviewedHead),
  )
}

function publicationPermitsPromotionIn(db: Database, row: PrDeliveryRow): boolean {
  const publication = readPublicationRowIn(db, row.projectDirectory, row.targetID)
  if (
    !publication ||
    publication.taskID !== row.taskID ||
    publication.remote !== row.remote ||
    publication.repository !== row.repository ||
    publication.headBranch !== row.branch
  )
    return false
  // A published target can advance through PR Watch without another publication.
  // A queued or leased publication for a different head is still outstanding.
  switch (publication.state) {
    case "published":
      return !!publication.publishedCommit
    case "queued":
    case "publishing":
      return publication.reviewedCommit === row.reviewedHead
  }
}

function observesReviewedDraft(row: PrDeliveryRow, observation: PrDeliveryObservation): boolean {
  return (
    observation.authoritative === true &&
    observation.state === "OPEN" &&
    observation.draft === true &&
    !!observation.baseRevision &&
    observation.repository === row.repository &&
    observation.branch === row.branch &&
    observation.head === row.reviewedHead &&
    observation.base === row.expectedBaseBranch &&
    matchesPullRequestObservation(deliveryPullRequest(row), {
      ...observation,
      pullRequestURL: observation.pullRequestURL ?? row.pullRequestURL,
    })
  )
}

function sameCurrentDraft(current: PrDeliveryRow | undefined, row: PrDeliveryRow): boolean {
  return (
    current?.version === row.version &&
    (current.state === "stacked" || current.state === "standalone") &&
    current.currentHead === row.reviewedHead &&
    current.currentBaseBranch === row.expectedBaseBranch &&
    current.currentBaseRevision === row.currentBaseRevision
  )
}

function targetStillBound(stored: StoredIntegrationTarget, row: PrDeliveryRow): boolean {
  const { target } = stored
  return (
    target.repository === row.repository &&
    target.remote === row.remote &&
    target.branch === row.branch &&
    target.baseBranch === row.expectedBaseBranch &&
    target.baseRevision === row.expectedBaseRevision &&
    stored.observedHead === row.reviewedHead &&
    (target.landingTaskID === row.taskID || target.taskIDs.includes(row.taskID)) &&
    target.pullRequest !== null &&
    sameObservedPullRequest(deliveryPullRequest(row), target.pullRequest, row.repository)
  )
}

function draftChecksStillCurrent(
  db: Database,
  stored: StoredIntegrationTarget,
  row: PrDeliveryRow,
  draftChecks: readonly string[],
): boolean {
  const policy = stored.target.reviewPolicy
  if (policy?.promoteDraft !== true) return false
  const currentChecks = new Set([
    ...(policy.draftChecks ?? []),
    ...(repositoryReviewIn(db, row.projectDirectory).draftChecks ?? []),
  ])
  return currentChecks.size === draftChecks.length && draftChecks.every((c) => currentChecks.has(c))
}

export function mayPromoteDraftIn(
  db: Database,
  targets: CodeReviewIntegrationTargetStore,
  row: PrDeliveryRow,
  observation: PrDeliveryObservation,
  draftChecks: readonly string[],
): boolean {
  if (!observesReviewedDraft(row, observation)) return false
  if (!sameCurrentDraft(readPrDeliveryIn(db, row.projectDirectory, row.targetID), row)) return false
  const stored = targets.targetIn(db, row.targetID)
  return (
    !!stored &&
    targetStillBound(stored, row) &&
    draftChecksStillCurrent(db, stored, row, draftChecks) &&
    publicationPermitsPromotionIn(db, row) &&
    !hasOutstandingSpecialistIn(db, row)
  )
}
