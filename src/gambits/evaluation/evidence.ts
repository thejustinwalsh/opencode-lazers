import type { TaskRepository } from "../../storage.ts"
import { privacyStats, safeValue } from "../../trajectory/privacy.ts"

/** Versioned accounting evidence is paged independently of delivery history. */
export function evaluationEvidencePage(
  repository: TaskRepository,
  candidateID: string,
  taskID: string,
  taskRevision: number,
  after: { observationAfter?: number; accountingAfter?: number },
) {
  return repository.read((db) => {
    const observations = db
      .query<{ sequence: number; fact_json: string }, [string, string, number]>(
        `SELECT sequence,fact_json FROM gambit_observation_facts
       WHERE candidate_id=? AND unit_id=? AND sequence>? ORDER BY sequence LIMIT 50`,
      )
      .all(candidateID, `${taskID}:${taskRevision}`, after.observationAfter ?? 0)
    const sources = db
      .query<{ sequence: number; source_json: string }, [string, string, number]>(
        `SELECT s.sequence,s.source_json FROM gambit_economic_sources s WHERE (EXISTS(
        SELECT 1 FROM gambit_observation_accounting a
        JOIN gambit_observation_facts f ON f.sequence=a.observation_sequence
        WHERE a.source_sequence=s.sequence AND f.candidate_id=?1 AND f.unit_id=?2)
        OR (s.task_id IS NULL AND json_extract(s.source_json,'$.publication')=1 AND EXISTS(
          SELECT 1 FROM gambit_observation_facts f WHERE f.candidate_id=?1 AND f.unit_id=?2
          AND s.project_key=json_extract(f.fact_json,'$.accounting.projectKey')
          AND s.sequence<=json_extract(f.fact_json,'$.accounting.overheadSequence')
          AND NOT EXISTS(SELECT 1 FROM gambit_economic_sources n
            WHERE n.project_key=s.project_key AND n.operation_key=s.operation_key
            AND n.sequence>s.sequence
            AND n.sequence<=json_extract(f.fact_json,'$.accounting.overheadSequence'))
        ))) AND s.sequence>?3 ORDER BY s.sequence LIMIT 50`,
      )
      .all(candidateID, `${taskID}:${taskRevision}`, after.accountingAfter ?? 0)
    const stats = privacyStats()
    return {
      observations: observations.map((row) => ({
        sequence: row.sequence,
        fact: safeValue(JSON.parse(row.fact_json), stats),
      })),
      accounting: sources.map((row) => ({
        sequence: row.sequence,
        source: safeValue(JSON.parse(row.source_json), stats),
      })),
      nextObservationAfter: observations.length === 50 ? observations.at(-1)!.sequence : null,
      nextAccountingAfter: sources.length === 50 ? sources.at(-1)!.sequence : null,
      accountingLimits:
        "50 fact/source versions per page; source details use trajectory credential/privacy redaction and bounded display. Exact native measurement/source versions remain in the immutable accounting evidence.",
    }
  })
}
