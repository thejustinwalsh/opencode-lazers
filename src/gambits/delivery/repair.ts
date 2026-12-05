import type { ProjectIndex } from "../../context/index.ts"
import type { RunnerCheckReceipt } from "../../runner/artifacts.ts"
import { workerAgent } from "../../runner/worker-agent.ts"
import type { AttemptRow } from "../../runner/store.ts"
import type { TaskRepository } from "../../storage.ts"
import { prepareGambitPacket } from "./prepare.ts"

/** Prepare optional advice for a repair prompt or the current completion tool response. */
export async function prepareRepairGambits(
  repository: TaskRepository,
  index: ProjectIndex,
  attempt: AttemptRow,
  correction: string,
  failures: {
    id: string
    attemptID: string
    check: Pick<RunnerCheckReceipt, "command" | "stdout" | "stderr">
  }[] = [],
  signal?: AbortSignal,
) {
  const task = repository.get(attempt.task_id)
  if (!task || (!failures.length && !correction.trim())) return
  return prepareGambitPacket({
    repository,
    index,
    task,
    sessionID: attempt.session_id,
    signal,
    agent: workerAgent(JSON.parse(attempt.policy).agent),
    instructions: `${JSON.stringify(task.proposal)}\n${correction}`,
    failure: {
      text: [
        correction,
        ...failures.map(({ check }) => `${check.command}\n${check.stdout}\n${check.stderr}`),
      ].join("\n"),
      key: `repair:${attempt.message_id}`,
      sourceAttemptID: failures[0]?.attemptID ?? attempt.id,
      evidenceIDs: failures.map((row) => row.id),
    },
  })
}
