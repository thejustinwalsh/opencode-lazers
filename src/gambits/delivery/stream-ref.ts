import { sourceRef } from "../../streams/source.ts"

export type GambitHistoryFilter = { sessionID: string; projectKey?: string; deliveryID?: string }
const deliveries = {
  sequence: "int",
  id: "text",
  task_id: "text",
  receipt: "json",
  task_state: "text",
  attempt_state: "text",
} as const
const lookups = {
  sequence: "int",
  id: "text",
  task_id: "text",
  attempt_id: "text",
  created_at: "int",
  elapsed_ms: "float",
  result: "text",
} as const
const checks = {
  id: "text",
  delivery_id: "text",
  attempt_id: "text",
  check_id: "text",
  artifact: "text",
  started_at: "int",
  ended_at: "int",
  exit_code: "int",
  timed_out: "int",
  aborted: "int",
  phases_complete: "int",
} as const

export const gambitHistoryRefs = {
  deliveries: sourceRef<GambitHistoryFilter, typeof deliveries>({
    name: "gambits.deliveries",
    columns: deliveries,
    detail: { original: "json" },
  }),
  lookups: sourceRef<GambitHistoryFilter, typeof lookups>({
    name: "gambits.lookups",
    columns: lookups,
  }),
  checks: sourceRef<GambitHistoryFilter, typeof checks>({
    name: "gambits.deliveryChecks",
    columns: checks,
  }),
}
