import { checkingInput } from "./task-completion.ts"
import { readCommitHandoff } from "./commit-handoff-store.ts"
import type { AttemptRow, RunnerStore } from "./store.ts"

/** The selected snapshot for the work submission currently being checked. */
export function checkingCommitHandoff(store: RunnerStore, attempt: AttemptRow) {
  if (JSON.parse(attempt.policy).commitHandoff !== true) return
  return store.read((db) =>
    readCommitHandoff(db, {
      attemptID: attempt.id,
      assignmentID: attempt.message_id,
      inputID: checkingInput(db, attempt) ?? attempt.message_id,
    }),
  )
}

export function verificationWorkspace(store: RunnerStore, attempt: AttemptRow): string {
  if (JSON.parse(attempt.policy).commitHandoff !== true) return attempt.workspace
  const workspace = checkingCommitHandoff(store, attempt)?.checkedWorkspace
  if (!workspace) throw new Error("The submission has no native verification checkout")
  return workspace
}
