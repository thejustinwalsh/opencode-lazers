import type { TaskRepository } from "../../storage.ts"
import type { GambitRun, GambitStore } from "../store.ts"
import { evaluationPage } from "./records.ts"
import { reviewDataKey } from "./collect.ts"

/** Snapshot the exact review input before queueing its native input. Replay reads
 * the saved bytes, not today's outcomes. Builder output cannot score itself.
 */
export function reviewInput(repository: TaskRepository, projectKey: string, inventoryHash: string) {
  const evaluations = repository.read((db) =>
    db
      .query<
        {
          candidate_id: string
          summary_json: string
          state: string
          payload_json: string
        },
        [string]
      >(
        `SELECT e.candidate_id,e.summary_json,c.state,c.payload_json FROM gambit_evaluations e
     JOIN gambit_candidates c ON c.id=e.candidate_id WHERE c.project_key=?
     AND e.sequence=(SELECT MAX(n.sequence) FROM gambit_evaluations n WHERE n.candidate_id=c.id)
     ORDER BY e.sequence DESC LIMIT 50`,
      )
      .all(projectKey)
      .map((row) => ({
        candidateID: row.candidate_id,
        state: row.state,
        evaluation: JSON.parse(row.summary_json) as unknown,
        original: JSON.parse(row.payload_json) as unknown,
      })),
  )
  return {
    key: reviewDataKey(repository, projectKey, inventoryHash),
    evaluations,
    limits:
      "At most 50 latest revision evaluations; native evidence remains paged in lz-read-gambit. Do not infer benefit from Builder praise. Revise ineffective or harmful guidance only when research supports a changed action/applicability. Unchanged rewrites are deduplicated.",
  }
}

export function saveReviewInput(
  repository: TaskRepository,
  run: GambitRun,
  input: ReturnType<typeof reviewInput>,
) {
  repository.atomic((db) =>
    db
      .query(
        "INSERT INTO gambit_review_inputs(run_id,input_json) VALUES(?,?) ON CONFLICT(run_id) DO NOTHING",
      )
      .run(run.id, JSON.stringify(input)),
  )
}

export function savedReviewInput(repository: TaskRepository, runID: string) {
  return repository.read(
    (db) =>
      db
        .query<{ input_json: string }, [string]>(
          "SELECT input_json FROM gambit_review_inputs WHERE run_id=?",
        )
        .get(runID)?.input_json,
  )
}

export function lastReviewKey(repository: TaskRepository, projectKey: string) {
  return repository.read(
    (db) =>
      db
        .query<{ key: string }, [string]>(
          `SELECT json_extract(i.input_json,'$.key') AS key FROM gambit_review_inputs i
     JOIN gambit_builder_runs r ON r.id=i.run_id
     WHERE r.project_key=? AND (r.purpose='initialize' OR EXISTS(
       SELECT 1 FROM gambit_run_transitions t WHERE t.run_id=r.id AND t.to_state='creating'
     )) ORDER BY r.rowid DESC LIMIT 1`,
        )
        .get(projectKey)?.key,
  )
}

export function reviewEvaluationPage(repository: TaskRepository, candidateID: string, after = 0) {
  const page = evaluationPage(repository, candidateID, after)
  return {
    evaluations: page,
    nextEvaluationAfter: page.length === 50 ? page.at(-1)!.sequence : null,
  }
}

export function claimWeeklyReview(
  repository: TaskRepository,
  store: GambitStore,
  projectKey: string,
  expectedDue: number,
  nextDue: number,
  record: () => void,
) {
  return repository.atomic(() => {
    const settings = store.settings(projectKey)
    if (
      settings.reviewInterval !== "weekly" ||
      settings.nextDueAt !== expectedDue ||
      settings.initializedAt === null ||
      store.openRun(projectKey)
    )
      return false
    record()
    store.setSettings(projectKey, { nextDueAt: nextDue })
    return true
  })
}

export function weeklyReviewDue(
  settings: { reviewInterval: string; initializedAt: number | null; nextDueAt: number | null },
  now: number,
) {
  return (
    settings.reviewInterval === "weekly" &&
    settings.initializedAt !== null &&
    settings.nextDueAt !== null &&
    settings.nextDueAt <= now
  )
}
