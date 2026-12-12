import type { Database } from "bun:sqlite"
import { pendingTaskCancelIn } from "../task-cancel.ts"

type LandingBinding = {
  planID: string
  sessionID: string
  planState: string
  taskState: string | null
}

/** A target review owns its Architect handoff. Targets without a review use their latest task placement. */
export function landingBindingIn(db: Database, project: string, targetID: string, taskID: string) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='runner_nodes' AND type='table'").get())
    return
  const hasReviews = !!db
    .query("SELECT 1 FROM sqlite_master WHERE name='runner_integration_reviews' AND type='table'")
    .get()
  const review =
    hasReviews &&
    db
      .query<LandingBinding, [string, string, string]>(
        `SELECT p.id AS planID,p.owner AS sessionID,p.state AS planState,n.state AS taskState
     FROM runner_integration_reviews r JOIN runner_plans p ON p.id=r.plan_id AND p.project_directory=r.project_directory
     LEFT JOIN runner_nodes n ON n.plan_id=p.id AND n.task_id=?3
     WHERE r.project_directory=?1 AND r.target_id=?2 AND r.state<>'superseded'
     AND EXISTS (SELECT 1 FROM json_each(r.task_ids_json) task WHERE task.value=?3)
     ORDER BY r.updated_at DESC,p.id DESC LIMIT 1`,
      )
      .get(project, targetID, taskID)
  const placement = db
    .query<LandingBinding, [string, string, string]>(
      `SELECT p.id AS planID,p.owner AS sessionID,p.state AS planState,n.state AS taskState
     FROM code_review_integration_target_tasks t JOIN runner_nodes n ON n.task_id=t.task_id
     JOIN runner_plans p ON p.id=n.plan_id AND p.project_directory=t.project_directory
     WHERE t.project_directory=? AND t.target_id=? AND t.task_id=?
     ORDER BY n.spec_revision DESC LIMIT 1`,
    )
    .get(project, targetID, taskID)
  const owner = review || placement
  if (!owner) return
  // A cross-plan review can own the wake while a different plan owns this landing task.
  const cancelled =
    bindingCancelledIn(db, owner, taskID) ||
    (!!placement && placement.planID !== owner.planID && bindingCancelledIn(db, placement, taskID))
  return { planID: owner.planID, sessionID: owner.sessionID, cancelled }
}

export function landingCancelledIn(
  db: Database,
  project: string,
  targetID: string,
  taskID: string,
) {
  return !!landingBindingIn(db, project, targetID, taskID)?.cancelled
}

function bindingCancelledIn(db: Database, current: LandingBinding, taskID: string) {
  return (
    current.planState === "cancelling" ||
    current.planState === "cancelled" ||
    current.taskState === "cancelled" ||
    ((current.planState === "running" || current.planState === "blocked") &&
      !!pendingTaskCancelIn(db, current.planID, taskID))
  )
}
