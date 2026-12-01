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
    .query<{ source: string; context: string }, [string, string]>(
      `SELECT f.source,f.context FROM gambit_observation_current c JOIN gambit_observation_facts f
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
  db.query(
    `INSERT INTO gambit_observation_review_current(candidate_id,unit_id,source_key,sequence)
    VALUES(?,?,?,?) ON CONFLICT(candidate_id,unit_id) DO UPDATE SET
    source_key=excluded.source_key,sequence=excluded.sequence
    WHERE gambit_observation_review_current.source_key IS NOT excluded.source_key`,
  ).run(fact.candidateID, fact.unitID, fact.reviewSource ?? fact.source, sequence.sequence)
  if (fact.accounting)
    db.query(
      `INSERT INTO gambit_observation_accounting(observation_sequence,source_sequence)
      SELECT ?,s.sequence FROM gambit_economic_current c
      JOIN gambit_economic_sources s ON s.sequence=c.sequence
      WHERE c.project_key=? AND (s.task_id=? OR (? IS NULL AND s.task_id IS NULL))`,
    ).run(
      sequence.sequence,
      fact.accounting.projectKey,
      fact.accounting.taskID,
      fact.accounting.overheadSequence ?? null,
    )
  return { previousContext: previous?.context }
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
      MAX(json_extract(f.fact_json,'$.moneyTotal')) AS moneyMax,
      SUM(json_extract(f.fact_json,'$.moneyTotal')*json_extract(f.fact_json,'$.moneyTotal')) AS moneySquares,
      SUM(CASE WHEN json_extract(f.fact_json,'$.outcome')='success' THEN json_extract(f.fact_json,'$.moneyTotal') ELSE 0 END) AS moneySuccessTotal,
      COUNT(json_extract(f.fact_json,'$.effortTotal')) AS effortKnown,
      SUM(json_extract(f.fact_json,'$.effortTotal')) AS effortTotal,
      MAX(json_extract(f.fact_json,'$.effortTotal')) AS effortMax,
      SUM(json_extract(f.fact_json,'$.effortTotal')*json_extract(f.fact_json,'$.effortTotal')) AS effortSquares,
      SUM(CASE WHEN json_extract(f.fact_json,'$.outcome')='success' THEN json_extract(f.fact_json,'$.effortTotal') ELSE 0 END) AS effortSuccessTotal
      ,COUNT(DISTINCT json_extract(f.fact_json,'$.accounting.cohortKey')) AS cohortVersions
      ,MIN(json_extract(f.fact_json,'$.accounting.cohortKey')) AS cohortKey
      ,COUNT(DISTINCT json_extract(f.fact_json,'$.accounting.marketBasis')) AS marketVersions
      ,MIN(json_extract(f.fact_json,'$.accounting.marketBasis')) AS marketBasis
     FROM gambit_observation_current c JOIN gambit_observation_facts f ON f.sequence=c.sequence
     WHERE c.candidate_id=? AND f.context=?
       AND json_extract(f.fact_json,'$.design')!='active-use' GROUP BY arm LIMIT 2`,
    )
    .all(candidateID, context)
  const arms = { with: emptyArm(), without: emptyArm() }
  for (const row of rows) {
    const arm = arms[row.arm as keyof typeof arms]
    for (const key of Object.keys(arm) as Array<keyof Arm>) arm[key] = Number(row[key] ?? 0)
    if (Number(row.cohortVersions) > 1) {
      arm.moneyKnown = 0
      arm.effortKnown = 0
    }
    if (Number(row.marketVersions) > 1) arm.moneyKnown = 0
  }
  if (new Set(rows.map((row) => row.marketBasis).filter(Boolean)).size > 1)
    arms.with.moneyKnown = arms.without.moneyKnown = 0
  if (new Set(rows.map((row) => row.cohortKey)).size > 1) {
    arms.with.moneyKnown = arms.with.effortKnown = 0
    arms.without.moneyKnown = arms.without.effortKnown = 0
  }
  const unread = db
    .query<{ missing: number }, [string]>(
      `SELECT EXISTS(SELECT 1 FROM gambit_deliveries d WHERE d.candidate_id=?
      AND NOT EXISTS(SELECT 1 FROM gambit_observation_current c
        WHERE c.candidate_id=d.candidate_id AND c.unit_id=d.task_id||':'||d.task_revision)) AS missing`,
    )
    .get(candidateID)!.missing
  if (unread) {
    arms.with.moneyKnown = arms.with.effortKnown = 0
    arms.without.moneyKnown = arms.without.effortKnown = 0
  }
  return arms
}

/**
 * Publication of a corrected native valuation may precede the cursor reaching
 * every affected observation. Do not admit on yesterday's economic evidence in
 * that window, including for revisions outside the current reconciliation page.
 */
export function currentSupport(
  db: Database,
  candidateID: string,
  projectKey: string,
  otherThan = "",
) {
  return db
    .query(
      `SELECT 1 FROM gambit_evaluations e WHERE e.candidate_id=?1 AND e.context<>?2 AND e.version=?3
       AND json_extract(e.summary_json,'$.decision') IN ('improving','cost-only','effort-only')
       AND (json_extract(e.summary_json,'$.decision')='improving' OR EXISTS(
         SELECT 1 FROM gambit_evaluation_cursor k WHERE k.project_key=?4
           AND k.builder_after=0 AND k.builder_revision=k.builder_completed))
       AND NOT EXISTS(SELECT 1 FROM gambit_evaluations n WHERE n.candidate_id=e.candidate_id
         AND n.context=e.context AND n.sequence>e.sequence)
       AND NOT EXISTS(
         SELECT 1 FROM gambit_evaluation_sources l
         JOIN gambit_observation_facts f ON f.sequence=l.observation_sequence
         JOIN gambit_observation_current c ON c.candidate_id=f.candidate_id AND c.unit_id=f.unit_id
         WHERE l.evaluation_sequence=e.sequence AND (
           c.sequence<>f.sequence OR (
             json_extract(e.summary_json,'$.decision')!='improving' AND (
               json_extract(f.fact_json,'$.accounting.deliveryWatermark') IS NOT
                 (SELECT MAX(sequence) FROM gambit_deliveries WHERE project_key=?4)
               OR json_extract(f.fact_json,'$.accounting.overheadSequence') IS NOT
                 COALESCE((SELECT MAX(s.sequence) FROM gambit_economic_sources s
                   WHERE s.project_key=?4 AND s.task_id IS NULL),0)
               OR EXISTS(
                 SELECT 1 FROM gambit_economic_current ec
                 JOIN gambit_economic_sources s ON s.sequence=ec.sequence
                 WHERE ec.project_key=?4 AND s.task_id=json_extract(f.fact_json,'$.accounting.taskID')
                 AND NOT EXISTS(SELECT 1 FROM gambit_observation_accounting a
                   WHERE a.observation_sequence=f.sequence AND a.source_sequence=s.sequence)
               )
             )
           )
         )
       ) LIMIT 1`,
    )
    .get(candidateID, otherThan, EVALUATOR, projectKey)
}

/** Evaluation and delivery eligibility change share the owning repository transaction. */
export function evaluateIn(db: Database, candidateID: string, context: string, at: number) {
  const candidate = db
    .query<{ state: string; project_key: string }, [string]>(
      "SELECT state,project_key FROM gambit_candidates WHERE id=?",
    )
    .get(candidateID)
  if (!candidate) throw new Error("Gambit candidate is missing")
  const observationWatermark = db
    .query<{ watermark: number; candidateWatermark: number }, [string, string]>(
      `SELECT COALESCE(MAX(CASE WHEN f.context=? THEN f.sequence END),0) AS watermark,
        COALESCE(MAX(f.sequence),0) AS candidateWatermark FROM gambit_observation_current c
     JOIN gambit_observation_facts f ON f.sequence=c.sequence WHERE c.candidate_id=?`,
    )
    .get(context, candidateID)!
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
      : ["improving", "cost-only", "effort-only"].includes(summary.decision) ||
          currentSupport(db, candidateID, candidate.project_key, context)
        ? "active"
        : "candidate"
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
    WHERE c.candidate_id=? AND f.context=? AND json_extract(f.fact_json,'$.design')!='active-use'`,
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
