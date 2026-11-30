import type { ProjectIndex } from "../../context/index.ts"
import type { RunnerCheckReceipt } from "../../runner/artifacts.ts"
import { checkSucceeded } from "../../runner/checks.ts"
import { workerAgent } from "../../runner/worker-agent.ts"
import type { AttemptRow } from "../../runner/store.ts"
import type { TaskRepository } from "../../storage.ts"
import { prepareTaskGambits } from "./prepare.ts"

/** Called only while the existing runner prepares its already-authorized repair/resume prompt. */
export async function prepareRepairGambits(
  repository: TaskRepository,
  index: ProjectIndex,
  attempt: AttemptRow,
  correction: string,
) {
  const task = repository.get(attempt.task_id)
  if (!task) return ""
  const failures = repository
    .read((db) =>
      db
        .query<{ id: string; attempt_id: string; body: string }, [string, string, number]>(
          `SELECT e.id,e.attempt_id,e.body FROM runner_evidence e JOIN runner_attempts a ON a.id=e.attempt_id
     WHERE e.plan_id=? AND e.task_id=? AND a.number<=? AND e.kind='verification'
       AND e.rowid IN (SELECT MAX(v.rowid) FROM runner_evidence v
         WHERE v.plan_id=e.plan_id AND v.task_id=e.task_id AND v.kind='verification'
         GROUP BY json_extract(v.body,'$.id'))
     ORDER BY a.number DESC,e.rowid DESC LIMIT 100`,
        )
        .all(attempt.plan_id, attempt.task_id, attempt.number),
    )
    .filter((row) => !checkSucceeded(JSON.parse(row.body) as RunnerCheckReceipt))
  if (!failures.length && !correction.trim()) return ""
  return prepareTaskGambits({
    repository,
    index,
    task,
    sessionID: attempt.session_id,
    agent: workerAgent(JSON.parse(attempt.policy).agent),
    instructions: JSON.stringify(task.proposal),
    failure: {
      text: [
        correction,
        ...failures.map((row) => {
          const check = JSON.parse(row.body) as RunnerCheckReceipt
          return `${check.command}\n${check.stdout}\n${check.stderr}`
        }),
      ].join("\n"),
      key: `repair:${attempt.message_id}`,
      sourceAttemptID: failures[0]?.attempt_id ?? attempt.id,
      evidenceIDs: failures.map((row) => row.id),
    },
  })
}
