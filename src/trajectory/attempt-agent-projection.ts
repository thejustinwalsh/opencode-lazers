import type { ProjectionSpec } from "../projections/owner.ts"
import {
  ATTEMPT_AGENT_PROJECTION,
  ATTEMPT_AGENT_TABLE,
  attemptAgentRows,
} from "./attempt-agent-schema.ts"

const PAGE_ROWS = 500
export const attemptAgentProjection: ProjectionSpec = {
  name: ATTEMPT_AGENT_PROJECTION,
  generation: 1,
  backfill: [
    {
      name: "attempts",
      page(db, _scope, after) {
        const below =
          after > 0
            ? after
            : (db
                .query<{ id: number | null }, []>("SELECT MAX(rowid) AS id FROM runner_attempts")
                .get()?.id ?? 0) + 1
        const page = db
          .query<{ id: number | null; n: number }, [number, number]>(
            "SELECT MIN(rowid) AS id, COUNT(*) AS n FROM (SELECT rowid FROM runner_attempts WHERE rowid<? ORDER BY rowid DESC LIMIT ?)",
          )
          .get(below, PAGE_ROWS)!
        if (page.id !== null) {
          db.query(
            `INSERT OR IGNORE INTO ${ATTEMPT_AGENT_TABLE}(source_id,id,project_directory,task_id,plan_id,started_at,agent_id)
          SELECT source_id,id,project_directory,task_id,plan_id,started_at,agent_id
          FROM (${attemptAgentRows("a.rowid>=? AND a.rowid<?")}) WHERE agent_id IS NOT NULL`,
          ).run(page.id, below)
        }
        return { next: page.id ?? 1, done: page.n < PAGE_ROWS || page.id === 1 }
      },
    },
  ],
}
