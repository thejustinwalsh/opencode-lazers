import type { Database } from "bun:sqlite"
import { WORKTREE_CLEANUP_FALLBACK_MS } from "../runtime-helpers.ts"

type Checkout = {
  id: string
  planID: string
  taskID: string | null
  workspace: string
  due: number
}
export type VerificationCheckout = Checkout &
  ({ kind: "accepted"; checkedCommit: string | null; finalCommit: string } | { kind: "superseded" })
type FinishedCheckout = VerificationCheckout | (Checkout & { kind: "review" })

const openForMaintenance = "p.state NOT IN ('cleaning','cleanup-blocked','cancelled')"
const verificationIdle = (workspace: string, project?: string) => `
  NOT EXISTS (SELECT 1 FROM runner_attempts busy WHERE busy.workspace=${workspace}
    ${project ? `AND busy.project_directory=${project}` : ""}
    AND busy.state IN ('preparing','running','verifying'))
  AND NOT EXISTS (SELECT 1 FROM runner_commit_handoffs other JOIN runner_attempts active ON active.id=other.attempt_id
    WHERE other.checked_workspace=${workspace} ${project ? `AND active.project_directory=${project}` : ""}
    AND active.state IN ('preparing','running','verifying'))`

export function nextFinishedCheckout(db: Database, project: string) {
  return db
    .query<FinishedCheckout, [string, number]>(
      `WITH candidates(kind,id,planID,taskID,workspace,updated,checkedCommit,finalCommit) AS (
        SELECT 'review',r.id,r.plan_id,r.task_id,r.workspace,r.updated_at,NULL,NULL
        FROM runner_integration_reviews r WHERE r.project_directory=?1 AND r.state IN ('landed','superseded') AND r.workspace IS NOT NULL
        AND EXISTS (SELECT 1 FROM runner_effects creation WHERE creation.plan_id=r.plan_id
          AND creation.kind='integration-review-worktree' AND creation.state='completed'
          AND json_extract(creation.payload,'$.reviewID')=r.id AND json_extract(creation.receipt,'$.workspace')=r.workspace)
        UNION ALL
        SELECT 'accepted',h.handoff_id,a.plan_id,a.task_id,h.checked_workspace,h.updated_at,h.checked_commit,h.final_commit
        FROM runner_attempts a JOIN runner_commit_handoffs h ON h.attempt_id=a.id
        WHERE a.project_directory=?1 AND a.state='accepted' AND h.checked_workspace IS NOT NULL
          AND h.final_commit=a.artifact
        UNION ALL
        SELECT 'superseded',h.handoff_id,a.plan_id,a.task_id,paths.value,h.updated_at,NULL,NULL
        FROM runner_attempts a JOIN runner_commit_handoffs h ON h.attempt_id=a.id, json_each(h.retired_workspaces) paths
        WHERE a.project_directory=?1 AND paths.type='text' AND paths.value IS NOT h.checked_workspace
      )
      SELECT c.*,coalesce(json_extract(e.receipt,'$.retryCheckedAt') + ?2,0) AS due
      FROM candidates c JOIN runner_plans p ON p.id=c.planID
      LEFT JOIN runner_effects e ON e.plan_id=c.planID AND e.kind='worktree-remove'
        AND json_extract(e.payload,'$.workspace')=c.workspace AND e.state<>'failed'
      WHERE ${openForMaintenance} AND (e.id IS NULL OR e.state<>'completed')
        AND (c.kind='review' OR (${verificationIdle("c.workspace", "?1")}))
      ORDER BY due,c.updated,c.id LIMIT 1`,
    )
    .get(project, WORKTREE_CLEANUP_FALLBACK_MS)
}

export function finishedVerificationIsCurrent(
  db: Database,
  project: string,
  candidate: VerificationCheckout,
): boolean {
  const accepted = candidate.kind === "accepted"
  return Boolean(
    db
      .query(
        `SELECT 1 FROM runner_commit_handoffs h
         JOIN runner_attempts a ON a.id=h.attempt_id JOIN runner_plans p ON p.id=a.plan_id
         WHERE h.handoff_id=?1 AND a.plan_id=?2 AND a.project_directory=?3
           AND ${openForMaintenance} AND ${verificationIdle("?4")}
           AND ${
             accepted
               ? `h.checked_workspace=?4 AND a.state='accepted' AND h.final_commit=a.artifact
                  AND h.checked_commit IS ?5 AND h.final_commit=?6`
               : `h.checked_workspace IS NOT ?4 AND EXISTS
                    (SELECT 1 FROM json_each(h.retired_workspaces) WHERE type='text' AND value=?4)`
           }`,
      )
      .get(
        candidate.id,
        candidate.planID,
        project,
        candidate.workspace,
        ...(accepted ? [candidate.checkedCommit, candidate.finalCommit] : []),
      ),
  )
}
