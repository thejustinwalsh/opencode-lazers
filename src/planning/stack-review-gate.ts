import { landingCancelledIn } from "../runner/pr-delivery/landing-binding.ts"
import { repositoryReviewIn } from "../projects/settings.ts"
import type { StackMember } from "../runner/stack-watch/host.ts"
import type { TaskRepository } from "../storage.ts"
import { readReviewWatchIn, type PrReviewWatch } from "../runner/pr-delivery/review-watch.ts"

export type StackReviewGateInput = {
  taskID: string
  repository: string
  remote: string
  mergePolicy: "manual" | "auto" | null | undefined
  members: readonly StackMember[]
  actionID?: string
}

export type StackReviewGateResult = { allowed: true } | { allowed: false; reason: string }

export type StackReviewGate = (input: StackReviewGateInput) => StackReviewGateResult

type ReviewTarget = {
  targetID: string
  mergePolicy: string | null
  cancelled: boolean
  watch: PrReviewWatch | undefined
}

/** Build the last pre-merge gate from the durable per-target review observations. */
export function createStackReviewGate(
  repository: TaskRepository,
  projectDirectory: string,
): StackReviewGate {
  return (input) => {
    const reviews = repository.read((db) =>
      input.members.map((member): ReviewTarget | undefined => {
        const matches = db
          .query<
            { targetID: string; mergePolicy: string | null; taskID: string | null },
            [string, string, number]
          >(
            `SELECT t.target_id AS targetID,t.merge_policy AS mergePolicy,
                    coalesce(t.landing_task_id,d.task_id) AS taskID
             FROM code_review_integration_targets t LEFT JOIN runner_pr_deliveries d USING(project_directory,target_id)
             WHERE t.project_directory=? AND t.repository=?
               AND json_extract(pull_request_json,'$.number')=?
             ORDER BY t.updated_at DESC,t.target_id LIMIT 2`,
          )
          .all(projectDirectory, input.repository, member.number)
        const target = matches.length === 1 ? matches[0] : undefined
        return target
          ? {
              targetID: target.targetID,
              mergePolicy: target.mergePolicy,
              cancelled:
                !!target.taskID &&
                landingCancelledIn(db, projectDirectory, target.targetID, target.taskID),
              watch: readReviewWatchIn(db, projectDirectory, target.targetID),
            }
          : undefined
      }),
    )
    const currentTarget = input.actionID
      ? repository.read((db) =>
          db
            .query<{ targetID: string }, [string, string]>(
              `SELECT target_id AS targetID FROM code_review_integration_target_tasks
               WHERE project_directory=? AND task_id=? LIMIT 1`,
            )
            .get(projectDirectory, input.taskID),
        )
      : undefined
    const { requiredHumanApprovals } = repository.read((db) =>
      repositoryReviewIn(db, projectDirectory),
    )
    for (const [index, member] of input.members.entries()) {
      if (member.state === "MERGED") continue
      const target = reviews[index]
      if (!target)
        return { allowed: false, reason: `PR #${member.number} has no enrolled review target.` }
      if (target.cancelled)
        return { allowed: false, reason: `The landing for PR #${member.number} was cancelled.` }
      if (input.actionID && target.mergePolicy !== "auto")
        return { allowed: false, reason: `PR #${member.number} requires an explicit manual merge.` }
      if (!target.watch)
        return { allowed: false, reason: `PR #${member.number} has no current review observation.` }
      if (target.watch.head !== member.head)
        return {
          allowed: false,
          reason: `PR #${member.number} review facts are stale for its current head.`,
        }
      if (target.watch.base && target.watch.base !== member.base)
        return {
          allowed: false,
          reason: `PR #${member.number} review facts target a different base.`,
        }
      if (member.baseHead && target.watch.baseRevision !== member.baseHead)
        return {
          allowed: false,
          reason: `PR #${member.number} review facts target a different base revision.`,
        }
      if ((target.watch.approvals?.length ?? 0) < requiredHumanApprovals)
        return {
          allowed: false,
          reason: `PR #${member.number} requires ${requiredHumanApprovals} human approvals on this head.`,
        }
      if (target.watch.state !== "mergeReady")
        return {
          allowed: false,
          reason: `PR #${member.number} is ${target.watch.state}: ${target.watch.brief}`,
        }
      if (
        target.watch.actionID &&
        currentTarget?.targetID === target.targetID &&
        target.watch.actionID !== input.actionID
      )
        return {
          allowed: false,
          reason: `PR #${member.number} review action is stale. Re-read GitHub before merging.`,
        }
    }
    return { allowed: true }
  }
}
