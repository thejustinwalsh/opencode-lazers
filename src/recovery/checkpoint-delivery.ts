import type { SteerWorkerInput } from "../runner/host.ts"
import type { HandoffActor, RecoveryCheckpointRecord } from "./handoff/schema.ts"
import type { HandoffStore } from "./handoff/store.ts"

export type SteerWorker = (input: SteerWorkerInput) => Promise<void>

/** What the worker reads. A status request asks for facts and offers no diagnosis. */
export function checkpointText(command: RecoveryCheckpointRecord): string {
  const status = command.intent === "status"
  const { check } = command
  return [
    status
      ? "Status request (continue the same task and workspace; do not stop or surrender ownership):"
      : "Architect checkpoint request (continue the same task and workspace; do not stop or surrender ownership):",
    `requestID: ${command.requestID}`,
    `concernID: ${command.concernID} version ${command.expectedVersion}`,
    `evidence boundary: ${command.evidenceBoundary.fromSequence}–${command.evidenceBoundary.throughSequence}`,
    command.guidance ??
      (status
        ? "In a few lines: what is done and what is partial, what you tried and the result, what is in the way, any assumption that changed, and what remains."
        : "Report concrete progress, current blockers, and the next useful approach."),
    ...(check
      ? [
          `The check that will show whether this worked: ${check.command}${check.workdir ? ` (in ${check.workdir})` : ""}`,
        ]
      : []),
    `${status ? "Answer" : "After reassessing the agreed outcome, use"} lz-respond-recovery-checkpoint with this requestID${status ? ", then carry on" : ""}. A response is a report, not completion or proof of quiescence.`,
  ].join("\n")
}

/**
 * Send one prepared checkpoint to the exact worker it names. The claim comes first, so a crash
 * after it leaves the delivery unknown and it is never sent twice. Undefined when another call
 * already claimed it.
 */
export async function deliverCheckpoint(
  store: HandoffStore,
  steer: SteerWorker,
  requestID: string,
  caller: HandoffActor,
  guidance?: (command: RecoveryCheckpointRecord) => Promise<string>,
) {
  const command = store.claimCheckpointDelivery(requestID, caller)
  if (!command) return undefined
  const finish = (admitted: boolean, detail?: string) =>
    store.finishCheckpointDelivery(command.requestID, command.messageID, admitted, detail)
  try {
    // Optional advice joins this already-claimed input. It cannot create a second steer,
    // replace the Architect's text, or prevent the required correction on lookup failure.
    let gambits = ""
    if (command.intent === "correction") {
      try {
        gambits = (await guidance?.(command)) ?? ""
      } catch {
        // A failed lookup leaves the claimed Architect correction intact.
      }
    }
    await steer({
      sessionID: command.source.sessionID,
      attemptID: command.source.attemptID,
      directory: command.source.workspace,
      ...(command.source.workerAgent ? { agent: command.source.workerAgent } : {}),
      id: command.messageID,
      text: checkpointText(command) + gambits,
      description:
        command.intent === "status"
          ? "LAZERS status request — continue in place"
          : "LAZERS recovery checkpoint — continue in place",
      metadata: { lazersRecoveryCheckpoint: command.requestID },
      confirm: () => store.assertCheckpointTarget(command.requestID, caller),
    })
  } catch (error) {
    return finish(false, `Native admission outcome is unknown: ${String(error).slice(0, 400)}`)
  }
  return finish(true)
}
