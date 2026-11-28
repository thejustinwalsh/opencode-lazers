import type { PanelProps } from "@opencode/plugin/gui"
import type { ReviewOpenRequest } from "../code-review/ui/state.ts"
import { reviewRequestForAttempt } from "../code-review/ui/attempt-navigation.ts"

export function openRadarReview(input: {
  open?: (session: PanelProps["session"], target: ReviewOpenRequest) => void
  session: PanelProps["session"]
  projectDirectory?: string
  taskID?: string
  attemptID: string
  status: string
  artifact?: string | null
  path?: string
}): boolean {
  if (!input.open || !input.projectDirectory || !input.taskID) return false
  input.open(input.session, {
    projectDirectory: input.projectDirectory,
    taskID: input.taskID,
    request: reviewRequestForAttempt(input),
    ...(input.path ? { path: input.path } : {}),
  })
  return true
}
