import type { TaskRepository } from "../../storage.ts"
import type { ManagedUsageIndexReader } from "../../models/managed-usage-valuation.ts"
import { valueOwnedOperation } from "../../models/operation-valuation.ts"
import { readOwnedOperation } from "../../managed-usage/owned-operation.ts"
import { saveSource, type SourceInput } from "./accounting-sources.ts"
import { taskNoticeBindings } from "./accounting-notices.ts"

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
  }
  const read = repository.read((db) =>
    readOwnedOperation(db, repository.projectDirectory, input.operation),
  )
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
) {
  let after = ""
  for (;;) {
    const parents = repository.read((db) =>
      db
        .query<{ parent_session_id: string }, [string, string]>(
          `SELECT DISTINCT r.parent_session_id FROM gambit_builder_runs r
       WHERE r.project_key=? AND r.parent_session_id>? AND EXISTS(
         SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='creating')
       ORDER BY r.parent_session_id LIMIT 100`,
        )
        .all(projectKey, after),
    )
    for (const parent of parents) {
      const children = repository.read((db) =>
        db
          .query<{ session_id: string }, [string, string]>(
            `SELECT r.session_id FROM gambit_builder_runs r WHERE r.project_key=? AND r.parent_session_id=?
         AND EXISTS(SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='creating')
         ORDER BY r.rowid LIMIT 10001`,
          )
          .all(projectKey, parent.parent_session_id)
          .map((row) => row.session_id),
      )
      await saveReportSource(
        repository,
        projectKey,
        parent.parent_session_id,
        children,
        null,
        readIndex,
        signal,
        at,
      )
    }
    if (parents.length < 100) return
    after = parents.at(-1)!.parent_session_id
  }
}

export async function refreshWorkerReportSources(
  repository: TaskRepository,
  projectKey: string,
  taskID: string,
  readIndex: ManagedUsageIndexReader,
  signal: AbortSignal,
  at: number,
) {
  const { targets } = repository.read((db) =>
    taskNoticeBindings(db, taskID, repository.projectDirectory),
  )
  let after = ""
  for (;;) {
    const parents = repository.read((db) =>
      db
        .query<{ parent_id: string }, [string, string]>(
          `SELECT DISTINCT COALESCE(h.parent_session_id,p.owner) AS parent_id
       FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
       LEFT JOIN host_session_state h ON h.project_directory=p.project_directory AND h.session_id=a.session_id
       WHERE a.task_id=? AND COALESCE(h.parent_session_id,p.owner)>?
       ORDER BY parent_id LIMIT 100`,
        )
        .all(taskID, after),
    )
    for (const parent of parents) {
      const children = repository.read((db) =>
        db
          .query<{ session_id: string }, [string, string]>(
            `SELECT a.session_id FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
         LEFT JOIN host_session_state h ON h.project_directory=p.project_directory AND h.session_id=a.session_id
         WHERE a.task_id=? AND COALESCE(h.parent_session_id,p.owner)=? ORDER BY a.rowid LIMIT 10001`,
          )
          .all(taskID, parent.parent_id)
          .map((row) => row.session_id),
      )
      await saveReportSource(
        repository,
        projectKey,
        parent.parent_id,
        children,
        taskID,
        readIndex,
        signal,
        at,
        [...(targets.get(parent.parent_id) ?? [])],
      )
      targets.delete(parent.parent_id)
    }
    if (parents.length < 100) break
    after = parents.at(-1)!.parent_id
  }
  for (const [parent, outcomes] of targets)
    await saveReportSource(repository, projectKey, parent, [], taskID, readIndex, signal, at, [
      ...outcomes,
    ])
}
