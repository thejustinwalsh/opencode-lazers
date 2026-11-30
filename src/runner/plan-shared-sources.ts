import type { RunnerStore } from "./store.ts"

type SharedSource = { taskID: string; attemptID: string; workspace: string; startingCommit: string }

/** Current cancelled shared attempts only; cancellation preserves the checkout's existing changes. */
export function cancelledSharedSources(store: RunnerStore, planID: string): SharedSource[] {
  return store
    .read((db) =>
      db
        .query<SharedSource, [string]>(
          `
    SELECT a.task_id AS taskID,a.id AS attemptID,a.workspace,a.base_commit AS startingCommit
    FROM runner_nodes n JOIN runner_attempts a ON a.id=(
      SELECT id FROM runner_attempts WHERE plan_id=n.plan_id AND task_id=n.task_id
      ORDER BY started_at DESC,number DESC LIMIT 1)
    WHERE n.plan_id=? AND n.state='cancelled' ORDER BY n.ordinal
  `,
        )
        .all(planID),
    )
    .filter((source) => store.isPlanHomeWorkspace(planID, source.workspace))
}
