import type { Database } from "bun:sqlite"
import { realpathSync } from "node:fs"
import { fingerprint } from "../identity.ts"
import { storedTranscriptSession } from "../transcript-meta/schema.ts"
import type { TranscriptMeasurement } from "../transcript-meta/measurements.ts"
import { MANAGED_USAGE_CATEGORIES } from "./contract.ts"

/** A creation/input binding supplied by the owning subsystem, not inferred from
 * native parentage, timestamps, idle or general live-session enrollment.
 */
export type OwnedOperation = {
  id: string
  sessionID: string
  inputID: string
  directory: string
  creationConfirmed: boolean
  settled: boolean
  route: { providerID: string; modelID: string; variant: string | null } | null
  // Complete history exclusively made of reports for these saved child bindings;
  // never a boundary within a shared/live session.
  reportChildren?: string[]
  reportOutcomes?: string[]
  integrationReview?: {
    id: string
    inputs: Array<{ id: string; route: OwnedOperation["route"] }>
  }
}

type NativeTotals = {
  agent: string | null
  directory: string | null
  busy: number
  pending_input: number
  pending_permissions: number
  pending_forms: number
  tokens_in: number | null
  tokens_out: number | null
  tokens_reasoning: number | null
  tokens_cache_read: number | null
  tokens_cache_write: number | null
}

function sameDirectory(expected: string, actual: string | null | undefined) {
  if (expected === actual) return true
  if (!actual) return false
  try {
    return realpathSync(expected) === realpathSync(actual)
  } catch {
    // Removed/denied aliases cannot establish identity; do not relocate a receipt.
    return false
  }
}

function snapshotMatches(messages: TranscriptMeasurement[], native: NativeTotals | null) {
  if (
    !native ||
    native.busy ||
    native.pending_input ||
    native.pending_permissions ||
    native.pending_forms
  )
    return false
  const totals = [
    native.tokens_in,
    native.tokens_out,
    native.tokens_reasoning,
    native.tokens_cache_read,
    native.tokens_cache_write,
  ]
  return MANAGED_USAGE_CATEGORIES.every((category, i) => {
    const values = messages
      .filter((message) => message.type === "assistant")
      .map((message) => message.categories?.[category])
    if (!values.length || values.some((value) => value?.status !== "observed")) return false
    return totals[i] === values.reduce((sum, value) => sum + value!.tokens!, 0)
  })
}

function inputHistoryIssues(messages: TranscriptMeasurement[], operation: OwnedOperation) {
  const review = operation.integrationReview
  if (review) return reviewInputIssues(messages, review)
  const inputs = messages.filter((message) => message.type === "user")
  const issues: string[] = []
  if (inputs.length !== 1 || inputs[0]?.id !== operation.inputID)
    issues.push("Shared, reused or missing operation input history.")
  if (
    !operation.route ||
    messages.some(
      (message) =>
        message.type === "assistant" && fingerprint(message.route) !== fingerprint(operation.route),
    )
  )
    issues.push("Missing or changed exact operation route.")
  return issues
}

function reviewInputIssues(
  messages: TranscriptMeasurement[],
  review: NonNullable<OwnedOperation["integrationReview"]>,
) {
  let index = 0
  let route: OwnedOperation["route"] = null
  for (const message of messages) {
    if (message.type === "user") {
      const input = review.inputs[index++]
      if (input?.id !== message.id || message.integrationReviewID !== review.id)
        return ["Unexpected or unowned native review input."]
      route = input.route
    } else if (
      message.type === "assistant" &&
      (!route || fingerprint(message.route) !== fingerprint(route))
    )
      return ["Missing or changed exact route for review input."]
  }
  return index === review.inputs.length && index > 0 ? [] : ["Missing native review input."]
}

function historyIssues(messages: TranscriptMeasurement[], operation: OwnedOperation) {
  if (operation.reportChildren)
    return reportHistoryIssues(messages, operation.reportChildren, operation.reportOutcomes ?? [])
  const issues = inputHistoryIssues(messages, operation)
  if (messages.some((message) => !["user", "assistant", "idle"].includes(message.type)))
    issues.push("Auxiliary, compacted or unsupported native history.")
  if (messages.some((message) => message.retry || message.failed || message.unownedWork))
    issues.push("Unmeasured failed provider retry or unowned tool/child work.")
  return issues
}
function reportHistoryIssues(
  messages: TranscriptMeasurement[],
  children: string[],
  outcomes: string[],
) {
  const allowed = new Set(children)
  const reported = new Set(messages.map((message) => message.reportChildID).filter(Boolean))
  const allowedOutcomes = new Set(outcomes)
  const observedOutcomes = new Set(
    messages.map((message) => message.outcomeBinding).filter(Boolean),
  )
  const issues: string[] = []
  if (
    (!children.length && !outcomes.length) ||
    children.some((child) => !reported.has(child)) ||
    outcomes.some((notice) => !observedOutcomes.has(notice))
  )
    issues.push("An owning child's native parent report is missing or pending.")
  if (
    messages.some(
      (message) =>
        !["assistant", "idle"].includes(message.type) &&
        !(
          message.type === "synthetic" &&
          (allowed.has(message.reportChildID!) || allowedOutcomes.has(message.outcomeBinding!))
        ),
    )
  )
    issues.push("Parent history is shared with unowned inputs or child reports.")
  if (messages.some((message) => message.retry || message.failed || message.unownedWork))
    issues.push("Unmeasured failed provider retry or unowned tool/child work.")
  if (messages.some((message) => message.type === "assistant" && !message.route))
    issues.push("Missing exact report-generation route.")
  return issues
}

export function readOwnedOperation(db: Database, project: string, operation: OwnedOperation) {
  const transcript = storedTranscriptSession(db, project, operation.sessionID)
  const messages = db
    .query<{ measurement_json: string }, [string, string]>(
      `SELECT measurement_json FROM transcript_measurements
     WHERE project_directory=? AND session_id=? ORDER BY ordinal LIMIT 513`,
    )
    .all(project, operation.sessionID)
    .map((row) => JSON.parse(row.measurement_json) as TranscriptMeasurement)
  const native = db
    .query<NativeTotals, [string, string]>(
      `SELECT agent,directory,busy,pending_input,pending_permissions,pending_forms,
     tokens_in,tokens_out,tokens_reasoning,tokens_cache_read,tokens_cache_write
     FROM host_session_state WHERE project_directory=? AND session_id=?`,
    )
    .get(project, operation.sessionID)
  const issues = historyIssues(messages, operation)
  if (!sameDirectory(operation.directory, native?.directory))
    issues.push("Missing or changed operation worktree identity.")
  if ((!operation.reportChildren && !operation.creationConfirmed) || !operation.settled)
    issues.push("Owning creation/input is not settled.")
  if (
    transcript?.state !== "available" ||
    transcript.compactions ||
    messages.length !== transcript.messageCount
  )
    issues.push("Transcript projection is incomplete or compacted.")
  if (messages.length > 512) issues.push("Operation exceeds this bounded accounting read.")
  if (!snapshotMatches(messages, native))
    issues.push("Missing categories or unreconciled auxiliary/failed usage.")
  return {
    operation,
    messages,
    issues,
    coverage: { native, transcript: transcript ?? null },
    source: fingerprint({ operation, transcript: transcript ?? null, messages, native }),
  }
}
export type OwnedOperationRead = ReturnType<typeof readOwnedOperation>
