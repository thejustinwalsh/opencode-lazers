import { timedRpc } from "../diagnostics/stall-probe.ts"
import { SessionBindings } from "./session-bindings.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { RunnerStore } from "./store.ts"

export function registerSessionBindings(ctx: Plugin.Context, store: RunnerStore) {
  return timedRpc(ctx.rpc).register(SessionBindings, {
    list: (input) =>
      Effect.sync(() => {
        const limit = input.limit ?? 50
        const cursor = input.cursor ?? ""
        const rows = store.read((db) =>
          db
            .query<{ sessionID: string }, [string, string, number]>(
              `WITH plans AS (
                 SELECT id, owner FROM runner_plans
                  WHERE project_directory=? AND state NOT IN ('integrated','cancelled')
               ), bindings(session_id) AS (
                 SELECT owner FROM plans
                 UNION
                 SELECT a.session_id FROM runner_attempts a JOIN plans ON plans.id=a.plan_id
                  WHERE a.state IN ('preparing','running','verifying')
                 UNION
                 SELECT phase.session_id FROM runner_task_phases phase JOIN plans ON plans.id=phase.plan_id
                  WHERE phase.phase<>'available'
                 UNION
                 SELECT review.session_id FROM runner_integration_reviews review JOIN plans ON plans.id=review.plan_id
                  WHERE review.state IN ('staged','running')
               )
               SELECT session_id AS sessionID FROM bindings
                WHERE session_id>? ORDER BY session_id LIMIT ?`,
            )
            .all(store.repository.projectDirectory, cursor, limit + 1),
        )
        const page = rows.slice(0, limit)
        return {
          items: page,
          nextCursor: rows.length > limit ? page.at(-1)!.sessionID : null,
        }
      }),
  })
}
