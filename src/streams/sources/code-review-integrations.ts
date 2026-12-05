import {
  RETAINED_LANDING,
  RETAINED_LANDING_AT,
  RETAINED_LANDING_ID,
} from "../../events/task-events-schema.ts"
import { defineSource } from "../source.ts"
import {
  integrationWindowColumns,
  type IntegrationWindowFilter,
} from "./code-review-integrations-ref.ts"

/** A full commit id from a landing's payload, or NULL. */
const commit = (field: "artifact" | "head") => {
  const value = `json_extract(e.payload,'$.${field}')`
  return `CASE WHEN typeof(${value})='text' AND length(${value}) IN (40,64)
          AND ${value} NOT GLOB '*[^0-9a-f]*' THEN ${value} ELSE NULL END`
}

/**
 * Landings of one task, oldest first: recorded target integrations, and landings recorded before
 * targets existed or without one. The latter come from `task_events`, which keeps a landing after
 * its plan node is gone; they stay `uncertain` and never prove a Since pair.
 */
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
          'remote', t.remote_name, 'repository', t.repository,
          'landingTaskID', t.landing_task_id, 'mergePolicy', t.merge_policy,
          'stackPolicy', t.stack_policy,
          'pullRequest', json(t.pull_request_json), 'createdAt', t.created_at, 'updatedAt', t.updated_at
        )) END AS integration_json
    FROM code_review_integrations i
    LEFT JOIN code_review_integration_targets t
      ON t.project_directory=i.project_directory AND t.target_id=i.target_id
    UNION ALL
    SELECT e.project_directory, ${RETAINED_LANDING_ID} AS integration_id,
      e.task_id, CAST(NULL AS TEXT) AS target_id, ${RETAINED_LANDING_AT} AS created_at,
      json_object(
        'id', ${RETAINED_LANDING_ID},
        'target', NULL, 'taskID', e.task_id, 'planID', e.plan_id,
        'attemptID', NULL, 'sourceBaseRevision', NULL,
        'sourceArtifactRevision', ${commit("artifact")},
        'sourceWorkspaceID', NULL, 'targetBeforeRevision', NULL,
        'targetAfterRevision', ${commit("head")},
        'landedCommits', json('[]'), 'proofID', NULL, 'lineage', 'uncertain',
        'batch', NULL, 'createdAt', ${RETAINED_LANDING_AT}
      ) AS integration_json
    FROM task_events e WHERE ${RETAINED_LANDING}
  ) AS integration_windows`,
  tables: [
    "code_review_integrations",
    "code_review_integration_targets",
    "code_review_integration_target_tasks",
    "task_events",
  ],
  key: ["created_at", "integration_id"],
  keyset: "disjoint-non-null",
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
