import type { TaskRepository } from "../../storage.ts"

export function claimDuePrDeliveries(
  repository: TaskRepository,
  now: number,
  leaseMs: number,
  limit: number,
  owner: string,
): string[] {
  return repository.atomic((db) =>
    db
      .query<{ id: string }, [string, number, string, number, number, number]>(
        `UPDATE runner_pr_deliveries SET lease_owner=?,lease_expires_at=?,version=version+1
     WHERE rowid IN (SELECT rowid FROM runner_pr_deliveries WHERE project_directory=?
       AND next_wake_at<=? AND (lease_owner IS NULL OR lease_expires_at<=?)
       ORDER BY next_wake_at,target_id LIMIT ?) RETURNING target_id AS id`,
      )
      .all(owner, now + leaseMs, repository.projectDirectory, now, now, limit)
      .map((row) => row.id),
  )
}

export function claimPrDelivery(
  repository: TaskRepository,
  targetID: string,
  now: number,
  leaseMs: number,
  owner: string,
) {
  return repository.atomic(
    (db) =>
      db
        .query(
          `UPDATE runner_pr_deliveries SET lease_owner=?,lease_expires_at=?,version=version+1,next_wake_at=?
     WHERE project_directory=? AND target_id=? AND (lease_owner IS NULL OR lease_expires_at<=?)`,
        )
        .run(owner, now + leaseMs, now, repository.projectDirectory, targetID, now).changes === 1,
  )
}

export function releasePrDelivery(repository: TaskRepository, targetID: string, owner: string) {
  repository.atomic((db) =>
    db
      .query(
        "UPDATE runner_pr_deliveries SET lease_owner=NULL,lease_expires_at=NULL WHERE project_directory=? AND target_id=? AND lease_owner=?",
      )
      .run(repository.projectDirectory, targetID, owner),
  )
}

export function retryPrDelivery(
  repository: TaskRepository,
  targetID: string,
  now: number,
  error: unknown,
  expectedVersion: number,
  owner: string,
) {
  repository.atomic((db) =>
    db
      .query(
        `UPDATE runner_pr_deliveries SET next_wake_at=?,reason=?,version=version+1,updated_at=?
     WHERE project_directory=? AND target_id=? AND version=? AND lease_owner=?`,
      )
      .run(
        now + 15_000,
        error instanceof Error ? error.message : String(error),
        now,
        repository.projectDirectory,
        targetID,
        expectedVersion,
        owner,
      ),
  )
}

export function nextPrDeliveryWake(repository: TaskRepository): number | undefined {
  return repository.read(
    (db) =>
      db
        .query<{ next: number | null }, [string]>(
          `SELECT min(due) AS next FROM (SELECT min(max(next_wake_at,coalesce(lease_expires_at,0))) AS due FROM runner_pr_deliveries
     WHERE project_directory=?1 AND next_wake_at IS NOT NULL UNION ALL SELECT min(next_cleanup_at) FROM runner_pr_check_workspaces WHERE project_directory=?1 AND next_cleanup_at IS NOT NULL)`,
        )
        .get(repository.projectDirectory)?.next ?? undefined,
  )
}
