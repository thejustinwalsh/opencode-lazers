import type { PlanningBody, Validation } from "./draft.ts"

import type { PlanningState } from "../runner/lifecycle-machines.ts"

/** What the plan view shows. Plain data, safe to cross the RPC boundary and the GUI bundle. */
export type ViewFinding = {
  id: string
  source: string
  revision: number
  draftId: string | null
  field: string | null
  severity: string | null
  confidence: string | null
  what: string
  failureScenario?: string
  suggestion?: string
  resolution: string
  stale: boolean
}
export type ViewQuestion = {
  id: string
  source: string
  revision: number
  question: string
  route: string
  answer: string | null
}
export type ViewAgent = {
  agent: string
  status: "starting" | "running" | "reviewed" | "not-run"
  attempts: number
  tokens: number
  durationMs: number
  reason?: string
}
export type ViewReview = {
  id: string
  stage: "review" | "final"
  revision: number
  agents: ViewAgent[]
  costUSD?: number
}
export type PlanningView = {
  id: string
  title: string
  state: PlanningState
  /** The latest revision. */
  revision: number
  /** The revision `body` is from. */
  shownRevision: number
  body: PlanningBody
  validation: Validation
  findings: ViewFinding[]
  questions: ViewQuestion[]
  reviews: ViewReview[]
  tasked?: { draftID: string; reference: string | null; changedFields: string[] }[]
}
