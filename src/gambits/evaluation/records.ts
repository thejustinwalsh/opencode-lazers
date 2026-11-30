import type { Database } from "bun:sqlite"
import type { TaskRepository } from "../../storage.ts"
import { lifecycleTransition } from "../../runner/lifecycle-machines.ts"
import {
  EVALUATOR,
  EvaluationSummary,
  Observation,
  emptyArm,
  metricTotal,
  type Arm,
} from "./contract.ts"
import { evaluateBenefit } from "./evaluate.ts"

/** Append corrected facts; replace only the derived current pointer, never native history. */
export function observeIn(db: Database, raw: Observation, at: number) {
  const fact = Observation.parse(raw)
  const previous = db
    .query<{ source: string }, [string, string]>(
      `SELECT f.source FROM gambit_observation_current c JOIN gambit_observation_facts f
     ON f.sequence=c.sequence WHERE c.candidate_id=? AND c.unit_id=?`,
    )
    .get(fact.candidateID, fact.unitID)
  if (previous?.source === fact.source) return false
  const sequence = db
    .query(
      `INSERT INTO gambit_observation_facts(candidate_id,unit_id,context,source,fact_json,created_at)
     VALUES(?,?,?,?,?,?) RETURNING sequence`,
    )
    .get(
      fact.candidateID,
      fact.unitID,
      fact.context,
      fact.source,
      JSON.stringify({
        ...fact,
        moneyTotal: metricTotal(fact.money),
        effortTotal: metricTotal(fact.effort),
      }),
      at,
    ) as { sequence: number }
  db.query(
    `INSERT INTO gambit_observation_current(candidate_id,unit_id,sequence)
    VALUES(?,?,?) ON CONFLICT(candidate_id,unit_id) DO UPDATE SET sequence=excluded.sequence`,
  ).run(fact.candidateID, fact.unitID, sequence.sequence)
  return true
}

function armsIn(db: Database, candidateID: string, context: string) {
  const rows = db
    .query<Record<string, number | string | null>, [string, string]>(
      `SELECT json_extract(f.fact_json,'$.arm') AS arm,
      SUM(json_extract(f.fact_json,'$.outcome')='success') AS success,
      SUM(json_extract(f.fact_json,'$.outcome')='failure') AS failure,
      SUM(json_extract(f.fact_json,'$.outcome')='pending') AS pending,
      SUM(json_extract(f.fact_json,'$.outcome')='censored') AS censored,
      SUM(json_extract(f.fact_json,'$.design')!='randomized-v2') AS unsupported,
      SUM(json_extract(f.fact_json,'$.recurrence')=1) AS recurrence,
      COUNT(json_extract(f.fact_json,'$.recurrence')) AS recurrenceKnown,
      COUNT(json_extract(f.fact_json,'$.moneyTotal')) AS moneyKnown,
      SUM(json_extract(f.fact_json,'$.moneyTotal')) AS moneyTotal,
      MAX(json_extract(f.fact_json,'$.money.upperBound')) AS moneyMax,
      COUNT(json_extract(f.fact_json,'$.effortTotal')) AS effortKnown,
      SUM(json_extract(f.fact_json,'$.effortTotal')) AS effortTotal,
      MAX(json_extract(f.fact_json,'$.effort.upperBound')) AS effortMax
     FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
     WHERE c.candidate_id=? AND f.context=? GROUP BY arm LIMIT 2`,
    )
    .all(candidateID, context)
  const arms = { with: emptyArm(), without: emptyArm() }
  for (const row of rows) {
    const arm = arms[row.arm as keyof typeof arms]
    for (const key of Object.keys(arm) as Array<keyof Arm>) arm[key] = Number(row[key] ?? 0)
  }
  return arms
}

/** Evaluation and delivery eligibility change share the owning repository transaction. */
export function evaluateIn(db: Database, candidateID: string, context: string, at: number) {
  const candidate = db
    .query<{ state: string }, [string]>("SELECT state FROM gambit_candidates WHERE id=?")
    .get(candidateID)
  if (!candidate) throw new Error("Gambit candidate is missing")
  const observationWatermark = db
    .query<{ watermark: number }, [string, string]>(
      `SELECT COALESCE(MAX(f.sequence),0) AS watermark FROM gambit_observation_current c
     JOIN gambit_observation_facts f ON f.sequence=c.sequence WHERE c.candidate_id=? AND f.context=?`,
    )
    .get(candidateID, context)!.watermark
  const regressions = db
    .query<{ evidence_id: string }, [string]>(
      "SELECT evidence_id FROM gambit_regressions WHERE candidate_id=? ORDER BY evidence_id LIMIT 100",
    )
    .all(candidateID)
    .map((row) => row.evidence_id)
  const watermark = JSON.stringify([observationWatermark, regressions])
  if (
    db
      .query(
        `SELECT 1 FROM gambit_evaluations
    WHERE candidate_id=? AND context=? AND watermark=? AND version=?`,
      )
      .get(candidateID, context, watermark, EVALUATOR)
  )
    return
  const arms = armsIn(db, candidateID, context)
  const summary = EvaluationSummary.parse(
    evaluateBenefit({
      context,
      treatment: arms.with,
      control: arms.without,
      regressions,
    }),
  )
  const target =
    summary.decision === "harmful" || summary.decision === "no-benefit"
      ? "retired"
      : ["improving", "cost-only", "effort-only"].includes(summary.decision)
        ? "active"
        : candidate.state
  // A late correction can retire an active revision; a retired revision never revives.
  const next =
    candidate.state === "retired" || target === candidate.state
      ? candidate.state
      : lifecycleTransition("gambitRevision", candidate.state, target)
  const row = db
    .query(
      `INSERT INTO gambit_evaluations
    (candidate_id,context,watermark,version,summary_json,from_state,to_state,created_at)
    VALUES(?,?,?,?,?,?,?,?) RETURNING sequence`,
    )
    .get(
      candidateID,
      context,
      watermark,
      EVALUATOR,
      JSON.stringify(summary),
      candidate.state,
      next,
      at,
    ) as { sequence: number }
  db.query(
    `INSERT INTO gambit_evaluation_sources(evaluation_sequence,observation_sequence)
    SELECT ?,f.sequence FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
    WHERE c.candidate_id=? AND f.context=?`,
  ).run(row.sequence, candidateID, context)
  if (next !== candidate.state)
    db.query("UPDATE gambit_candidates SET state=? WHERE id=?").run(next, candidateID)
  return summary
}

export function evaluationPage(repository: TaskRepository, candidateID: string, after = 0) {
  return repository.read((db) =>
    db
      .query<
        {
          sequence: number
          summary_json: string
          from_state: string
          to_state: string
          created_at: number
        },
        [string, number]
      >(
        `SELECT sequence,summary_json,from_state,to_state,created_at
    FROM gambit_evaluations WHERE candidate_id=? AND sequence>? ORDER BY sequence LIMIT 50`,
      )
      .all(candidateID, after)
      .map((row) => ({
        sequence: row.sequence,
        summary: JSON.parse(row.summary_json) as unknown,
        from: row.from_state,
        to: row.to_state,
        at: row.created_at,
      })),
  )
}
