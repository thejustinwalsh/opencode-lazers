import type { TaskRepository } from "../../storage.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import { valueOwnedOperation } from "../../models/operation-valuation.ts"
import { readOwnedOperation } from "../../managed-usage/owned-operation.ts"
import { measurementUnchanged, saveSource, type SourceInput } from "./accounting-sources.ts"
import { taskNoticeBindings } from "./accounting-notices.ts"
import type { ownedTaskReviews } from "./accounting-review.ts"

async function saveReportSource(
  repository: TaskRepository,
  projectKey: string,
  parent: string,
  children: string[],
  taskID: string | null,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
  outcomes?: string[],
  marketStamp?: string,
) {
  const directory = repository.read(
    (db) =>
      db
        .query<{ directory: string | null }, [string, string]>(
          "SELECT directory FROM host_session_state WHERE project_directory=? AND session_id=?",
        )
        .get(repository.projectDirectory, parent)?.directory ?? "",
  )
  const input: SourceInput = {
    operation: {
      id: taskID ? `worker-reports:${taskID}:${parent}` : `builder-reports:${parent}`,
      sessionID: parent,
      inputID: "",
      directory,
      creationConfirmed: false,
      settled: true,
      route: null,
      reportChildren: children,
      ...(outcomes?.length ? { reportOutcomes: outcomes } : {}),
    },
    taskID,
    category: taskID ? "work" : "review",
    ...(marketStamp === undefined ? {} : { marketStamp }),
  }
  const read = repository.read((db) =>
    readOwnedOperation(db, repository.projectDirectory, input.operation),
  )
  if (measurementUnchanged(repository, projectKey, input, read.source)) return
  saveSource(repository, projectKey, input, await valueOwnedOperation(read, readIndex, signal), at)
}

/** Native completion reports can themselves wake paid Architect generations.
 * Include their whole exclusively-owned history, or keep the shared gap unknown.
 */
export async function refreshBuilderReportSources(
  repository: TaskRepository,
  projectKey: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
  parents: Set<string>,
  marketStamp: string,
) {
  for (const parent of parents) {
    const children = repository.read((db) =>
      db
        .query<{ session_id: string }, [string, string]>(
          `SELECT r.session_id FROM gambit_builder_runs r WHERE r.project_key=? AND r.parent_session_id=?
         AND EXISTS(SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='creating')
         ORDER BY r.rowid LIMIT 513`,
        )
        .all(projectKey, parent)
        .map((row) => row.session_id),
    )
    await saveReportSource(
      repository,
      projectKey,
      parent,
      children,
      null,
      readIndex,
      signal,
      at,
      undefined,
      marketStamp,
    )
  }
}

export async function refreshWorkerReportSources(
  repository: TaskRepository,
  projectKey: string,
  taskID: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
  reviews: ReturnType<typeof ownedTaskReviews>["sessions"],
) {
  const { targets } = repository.read((db) =>
    taskNoticeBindings(db, taskID, repository.projectDirectory),
  )
  const parents = repository.read((db) => {
    const workers = db
      .query<{ parent_id: string; session_id: string }, [string]>(
        `SELECT COALESCE(h.parent_session_id,p.owner) AS parent_id,a.session_id
       FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
       LEFT JOIN host_session_state h ON h.project_directory=p.project_directory AND h.session_id=a.session_id
       WHERE a.task_id=? ORDER BY a.rowid LIMIT 33`,
      )
      .all(taskID)
    return Map.groupBy(
      [
        ...workers,
        ...reviews.map(({ operation, parent }) => ({
          parent_id: parent,
          session_id: operation.sessionID,
        })),
      ],
      (row) => row.parent_id,
    )
  })
  for (const [parent, children] of parents) {
    await saveReportSource(
      repository,
      projectKey,
      parent,
      [...new Set(children.map((row) => row.session_id))],
      taskID,
      readIndex,
      signal,
      at,
      [...(targets.get(parent) ?? [])],
    )
    targets.delete(parent)
  }
  for (const [parent, outcomes] of targets)
    await saveReportSource(repository, projectKey, parent, [], taskID, readIndex, signal, at, [
      ...outcomes,
    ])
}
