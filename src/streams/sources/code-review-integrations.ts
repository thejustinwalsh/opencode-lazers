import { defineSource } from "../source.ts"
import {
  integrationWindowColumns,
  type IntegrationWindowFilter,
} from "./code-review-integrations-ref.ts"

defineSource({
  name: "codeReview.integrations",
  table: `(
    SELECT i.project_directory, i.integration_id, i.task_id, i.target_id, i.created_at,
      CASE WHEN t.target_id IS NULL THEN i.integration_json ELSE
        json_set(i.integration_json, '$.target', json_object(
          'id', t.target_id, 'projectID', t.project_id,
          'taskIDs', json((SELECT json_group_array(task_id) FROM (
            SELECT task_id FROM code_review_integration_target_tasks m
            WHERE m.project_directory=t.project_directory AND m.target_id=t.target_id
            ORDER BY ordinal,task_id LIMIT 101
          ))),
          'branch', t.branch, 'baseBranch', t.base_branch, 'baseRevision', t.base_revision,
          'pullRequest', json(t.pull_request_json), 'createdAt', t.created_at, 'updatedAt', t.updated_at
        )) END AS integration_json
    FROM code_review_integrations i
    LEFT JOIN code_review_integration_targets t
      ON t.project_directory=i.project_directory AND t.target_id=i.target_id
  ) AS integration_windows`,
  tables: [
    "code_review_integrations",
    "code_review_integration_targets",
    "code_review_integration_target_tasks",
  ],
  key: ["integration_id"],
  orders: {
    created: [
      { column: "created_at", direction: "asc" },
      { column: "integration_id", direction: "asc" },
    ],
  },
  async authorize(input: IntegrationWindowFilter, context) {
    await context.assertRead(input.scope.sessionID)
    const found = context.read?.((db) =>
      db
        .query<{ present: number }, [string, string]>(
          "SELECT 1 AS present FROM tasks WHERE project_directory=? AND id=?",
        )
        .get(context.projectDirectory, input.taskID),
    )
    if (!found) throw new Error("Review task is unavailable in this project")
    return { ...input, projectDirectory: context.projectDirectory }
  },
  filter(input: IntegrationWindowFilter) {
    return {
      where: "project_directory=? AND task_id=?",
      params: [input.projectDirectory, input.taskID],
    }
  },
  columns: integrationWindowColumns,
})
