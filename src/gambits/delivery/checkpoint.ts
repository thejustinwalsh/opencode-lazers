import type { ProjectIndex } from "../../context/index.ts"
import type { RecoveryCheckpointRecord } from "../../recovery/handoff/schema.ts"
import type { TaskRepository } from "../../storage.ts"
import { prepareTaskGambits } from "./prepare.ts"

export async function prepareCheckpointGambits(
  repository: TaskRepository,
  index: ProjectIndex,
  command: RecoveryCheckpointRecord,
) {
  if (command.intent !== "correction") return ""
  const task = repository.get(command.source.taskID)
  if (!task) return ""
  return prepareTaskGambits({
    repository,
    index,
    task,
    sessionID: command.source.sessionID,
    agent: command.source.workerAgent ?? "lazers-implementor",
    instructions: `${JSON.stringify(task.proposal)}\n${command.guidance ?? ""}`,
    failure: {
      text: command.guidance ?? "",
      key: `checkpoint:${command.requestID}`,
      sourceAttemptID: command.source.attemptID,
      evidenceIDs: [],
      ...(command.check ? { check: command.check } : {}),
      messageID: command.messageID,
      checkpointRequestID: command.requestID,
    },
  })
}
