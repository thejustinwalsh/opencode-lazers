import { defineSource, type StreamContext } from "../../streams/source.ts"
import { gambitHistoryRefs, type GambitHistoryFilter } from "./stream-ref.ts"

async function authorize(input: GambitHistoryFilter, context: StreamContext) {
  if (!context.assertAction || !context.read)
    throw new Error("Gambit stream authorization is unavailable")
  await context.assertAction(input.sessionID, "lz-read-gambits", [context.projectDirectory])
  const projectKey = context.read(
    (db) =>
      db
        .query<{ key: string }, [string]>(
          "SELECT key FROM lazers_project_paths WHERE path=? LIMIT 1",
        )
        .get(context.projectDirectory)?.key,
  )
  if (!projectKey) throw new Error("Gambit project is not registered")
  return { ...input, projectKey }
}

defineSource({
  ...gambitHistoryRefs.deliveries,
  table: `(SELECT d.sequence,d.id,d.project_key,d.task_id,d.receipt_json AS receipt,
    n.state AS task_state,a.state AS attempt_state,c.payload_json AS original
    FROM gambit_deliveries d JOIN gambit_candidates c ON c.id=d.candidate_id
    JOIN runner_attempts a ON a.id=d.attempt_id
    JOIN runner_nodes n ON n.plan_id=a.plan_id AND n.task_id=d.task_id) AS gambit_history`,
  tables: ["gambit_deliveries", "gambit_candidates", "runner_attempts", "runner_nodes"],
  key: ["sequence"],
  orders: { newest: [{ column: "sequence", direction: "desc" }] },
  authorize,
  filter: (input: GambitHistoryFilter) => ({
    where: `project_key=?${input.deliveryID ? " AND id=?" : ""}`,
    params: [input.projectKey ?? "", ...(input.deliveryID ? [input.deliveryID] : [])],
  }),
})

defineSource({
  ...gambitHistoryRefs.lookups,
  table: "gambit_delivery_lookups",
  key: ["sequence"],
  orders: { newest: [{ column: "sequence", direction: "desc" }] },
  authorize,
  filter: (input: GambitHistoryFilter) => ({
    where: "project_key=?",
    params: [input.projectKey ?? ""],
  }),
})

defineSource({
  ...gambitHistoryRefs.checks,
  table: `(SELECT e.id,d.id AS delivery_id,d.project_key,e.attempt_id,e.artifact,
    json_extract(e.body,'$.id') AS check_id,json_extract(e.body,'$.startedAt') AS started_at,
    json_extract(e.body,'$.endedAt') AS ended_at,json_extract(e.body,'$.exitCode') AS exit_code,
    json_extract(e.body,'$.timedOut') AS timed_out,
    json_extract(e.body,'$.aborted') AS aborted,
    json_extract(e.body,'$.phasesComplete') AS phases_complete
    FROM gambit_deliveries d JOIN runner_attempts assigned ON assigned.id=d.attempt_id
    JOIN runner_evidence e ON e.plan_id=assigned.plan_id AND e.task_id=d.task_id
    JOIN runner_attempts a ON a.id=e.attempt_id AND a.number>=assigned.number
    WHERE e.kind='verification' AND e.created_at>=d.created_at
      AND json_extract(e.body,'$.startedAt')>=d.created_at) AS gambit_checks`,
  tables: ["gambit_deliveries", "runner_attempts", "runner_evidence"],
  key: ["id"],
  orders: {
    oldest: [
      { column: "started_at", direction: "asc" },
      { column: "id", direction: "asc" },
    ],
  },
  authorize,
  filter: (input: GambitHistoryFilter) => ({
    where: "project_key=? AND delivery_id=?",
    params: [input.projectKey ?? "", input.deliveryID ?? ""],
  }),
})
