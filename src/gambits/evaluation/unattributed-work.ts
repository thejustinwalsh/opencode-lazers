import type { Database } from "bun:sqlite"
import { reportSourceIncludesNotices, taskNoticeBindings } from "./accounting-notices.ts"

/** Native worker and direct child-report totals do not include the runner's
 * separately routed outcome notices, review sessions or graph check execution.
 * Presence is evidence of a coverage gap, not evidence that a second charge
 * (or a zero charge) belongs to this unit.
 */
export function unattributedWork(
  db: Database,
  taskID: string,
  project: string,
  projectKey: string,
) {
  const row = db
    .query<{ reviews: number; graphChecks: number }, [string]>(
      `WITH plans AS (SELECT plan_id FROM runner_nodes WHERE task_id=?)
       SELECT
         (SELECT COUNT(*) FROM plans p JOIN runner_integration_reviews r ON r.plan_id=p.plan_id
           WHERE r.session_id IS NOT NULL
             AND EXISTS(SELECT 1 FROM json_each(r.task_ids_json) WHERE value=?1)) AS reviews,
         (SELECT COUNT(*) FROM plans p JOIN runner_effects e ON e.plan_id=p.plan_id
           WHERE e.kind LIKE 'graph-verify:%') AS graphChecks`,
    )
    .get(taskID)!
  const scope = taskNoticeBindings(db, taskID, project)
  const notices =
    scope.unresolved ||
    [...scope.targets].some(
      ([sessionID, bindings]) =>
        !reportSourceIncludesNotices(db, projectKey, taskID, sessionID, bindings),
    )
  return {
    paidWork: Boolean(notices || row.reviews),
    activeEffort: Boolean(notices || row.reviews || row.graphChecks),
    facts: { ...row, notices },
  }
}
