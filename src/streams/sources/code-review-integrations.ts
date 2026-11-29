import { defineSource } from "../source.ts"
import {
  integrationWindowColumns,
  type IntegrationWindowFilter,
} from "./code-review-integrations-ref.ts"

defineSource({
  name: "codeReview.integrations",
  table: "code_review_integrations",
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
