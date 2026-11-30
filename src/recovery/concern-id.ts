import { createHash } from "node:crypto"

/** A stable UUID for one rule on one subject, so replays and reopens address one concern. */
export function concernIDFor(subjectID: string, ruleID: string): string {
  const h = createHash("sha256").update(`lazers-concern:${subjectID}:${ruleID}`).digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** One failing check of a task: one concern, whichever attempt runs it. `key` is the ledger's. */
export const checkConcernID = (taskID: string, key: string) =>
  concernIDFor(taskID, `check-recurring:${key}`)

/** The task's one health check. */
export const healthConcernID = (taskID: string) => concernIDFor(taskID, "health-check")

/** The runtime's one status request about a concern; every version of the concern reuses it. */
export const accountRequestID = (concernID: string) => `detector-account:${concernID}`
