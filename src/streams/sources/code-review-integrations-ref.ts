import type { Columns } from "../frame.ts"
import { sourceRef, type SourceRef } from "../source.ts"

type Scope = { kind: "project" | "session"; sessionID: string }
export type IntegrationWindowFilter = {
  scope: Scope
  taskID: string
  projectDirectory: string
}
type IntegrationWindowRequest = Omit<IntegrationWindowFilter, "projectDirectory">

export const integrationWindowColumns = {
  integration_id: "text",
  task_id: "text",
  target_id: "text",
  created_at: "int",
  integration_json: "json",
} as const satisfies Columns

export const integrationWindowRef: SourceRef<
  IntegrationWindowRequest,
  typeof integrationWindowColumns
> = sourceRef({ name: "codeReview.integrations", columns: integrationWindowColumns })
