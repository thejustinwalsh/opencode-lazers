import type { Database } from "bun:sqlite"

export function prTargetIDForTask(
  db: Database,
  project: string,
  taskID: string,
): string | undefined {
  if (
    !db
      .query(
        "SELECT 1 FROM pragma_table_info('code_review_integration_targets') WHERE name='landing_task_id'",
      )
      .get()
  )
    return
  return db
    .query<{ target_id: string }, [string, string]>(
      `SELECT t.target_id FROM code_review_integration_target_tasks m JOIN code_review_integration_targets t
     ON t.project_directory=m.project_directory AND t.target_id=m.target_id
     WHERE m.project_directory=? AND m.task_id=? AND t.repository IS NOT NULL AND t.landing_task_id IS NOT NULL`,
    )
    .get(project, taskID)?.target_id
}
