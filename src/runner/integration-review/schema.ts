import { queueUpgradeReviews } from "../task-phase.ts"
import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import { planKey } from "../identity-keys.ts"

const MODULE = schemaModules["integration-review"]

export const INTEGRATION_REVIEW_MODULE = { name: "integration-review", ...MODULE } as const

/** Every review change is one runner transition of this event; its payload names the review. */
export const INTEGRATION_REVIEW_EVENT = "INTEGRATION_REVIEW"

function createTable(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_integration_reviews (
      id TEXT PRIMARY KEY,
      project_directory TEXT NOT NULL,
      plan_id TEXT NOT NULL REFERENCES runner_plans(id),
      scope TEXT NOT NULL CHECK(scope IN ('task','plan')),
      task_id TEXT,
      task_ids_json TEXT NOT NULL,
      artifact TEXT NOT NULL,
      target_id TEXT,
      target_branch TEXT NOT NULL,
      baseline_head TEXT NOT NULL,
      candidate_head TEXT NOT NULL,
      final_commit TEXT,
      workspace TEXT,
      checks_json TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      state TEXT NOT NULL,
      report_json TEXT,
      problems_json TEXT NOT NULL DEFAULT '[]',
      architect_session_id TEXT NOT NULL,
      session_id TEXT,
      prompt_id TEXT,
      prompt_sent INTEGER NOT NULL DEFAULT 0,
      model_json TEXT,
      round INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      instructions TEXT,
      detail TEXT,
      completion_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS runner_integration_reviews_plan
      ON runner_integration_reviews(project_directory,plan_id,created_at,id);
    CREATE INDEX IF NOT EXISTS runner_integration_reviews_state
      ON runner_integration_reviews(project_directory,state);
    CREATE INDEX IF NOT EXISTS runner_integration_reviews_session
      ON runner_integration_reviews(session_id);
  `)
}

function ensureCompletionColumns(db: Database) {
  const columns = new Set(
    db
      .query<{ name: string }, []>("PRAGMA table_info('runner_integration_reviews')")
      .all()
      .map(({ name }) => name),
  )
  if (!columns.has("completion_json"))
    db.exec("ALTER TABLE runner_integration_reviews ADD COLUMN completion_json TEXT")
}

/** Generation 1 ran its own history table and thirteen states; its reviews and history carry over. */
function convertFirstGeneration(db: Database) {
  db.exec(`
    DROP INDEX IF EXISTS runner_integration_reviews_plan;
    DROP INDEX IF EXISTS runner_integration_reviews_target;
    ALTER TABLE runner_integration_reviews RENAME TO runner_integration_reviews_g1;
  `)
  createTable(db)
  db.exec(`
    INSERT INTO runner_integration_reviews
    SELECT review.id,review.project_directory,review.plan_id,review.scope,review.task_id,
      review.task_ids_json,review.artifact,review.target_id,review.target_branch,
      review.target_baseline_head,review.candidate_head,review.final_commit,review.workspace,
      review.checks_json,review.participants_json,
      CASE WHEN review.state IN ('staged','rejected','landed') THEN review.state
        WHEN review.report_json IS NOT NULL
          AND review.state IN ('report-ready','accepted','reconciling','repair-needed')
        THEN 'reported' ELSE 'stopped' END,
      review.report_json,
      CASE WHEN review.report_json IS NOT NULL
          AND review.state IN ('report-ready','accepted','reconciling','landed')
        THEN '[]'
        ELSE json_array(COALESCE(review.reason,'No complete report was recorded')) END,
      plan.owner,review.session_id,review.prompt_id,review.prompt_state IN ('sent','uncertain'),
      review.model_json,review.round,COALESCE(review.reason,'Not recorded'),NULL,
      COALESCE(review.reconciliation_reason,'Recorded as '||review.state||' by an earlier version'),
      NULL,
      review.created_at,review.updated_at,review.version
    FROM runner_integration_reviews_g1 review JOIN runner_plans plan ON plan.id=review.plan_id;
  `)
  const history = db.query<
    {
      plan_id: string
      task_id: string | null
      version: number
      payload: string
      created_at: number
    },
    []
  >(
    `SELECT review.plan_id,review.task_id,plan.version,history.created_at,
       json_object('reviewID',history.review_id,'event',history.event,'actor',history.actor,
         'requestID',history.request_id,'detail',json(history.payload_json)) AS payload
     FROM runner_integration_review_history history
     JOIN runner_integration_reviews_g1 review ON review.id=history.review_id
     JOIN runner_plans plan ON plan.id=review.plan_id
     ORDER BY history.sequence`,
  )
  const insert = db.query(
    "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at,plan_n) VALUES(?,?,?,?,?,?,?)",
  )
  for (const row of history.iterate())
    insert.run(
      row.plan_id,
      row.task_id,
      row.version,
      INTEGRATION_REVIEW_EVENT,
      row.payload,
      row.created_at,
      planKey(db, row.plan_id),
    )
  db.exec(`
    DROP TABLE runner_integration_review_history;
    DROP TABLE runner_integration_reviews_g1;
  `)
}

export function installIntegrationReviewSchema(db: Database): void {
  const first = db
    .query(
      "SELECT 1 FROM pragma_table_info('runner_integration_reviews') WHERE name='identity_key'",
    )
    .get()
  if (first) {
    convertFirstGeneration(db)
    queueUpgradeReviews(db)
  } else createTable(db)
  ensureCompletionColumns(db)
}
