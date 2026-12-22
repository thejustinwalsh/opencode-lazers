import type { AttemptModel, AttemptSummary } from "../tasks/attempt-summary.ts"
export type WorkerAttempt = {
  id: string
  number: number
  state: string
  startedAt: number
  toolCount: number
  model?: AttemptModel
  summary: AttemptSummary
  task?: { state: string; reason: string | null; planState: string; planReason: string | null }
  concern?: {
    line: string
    action?: "assess" | "acknowledge" | "steer" | "takeover" | "cancel"
    because?: string
  }
  takeover?: true
}
