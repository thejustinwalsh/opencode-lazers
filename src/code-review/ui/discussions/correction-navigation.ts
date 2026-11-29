import type { ReviewIntegrationsTransport } from "../integrations/transport.ts"
import type { CodeReviewIntegration } from "../../integrations/contract.ts"
import type { ReviewOpenRequest } from "../state.ts"

export type CorrectiveIntegrationSelection =
  | {
      status: "available"
      result: Awaited<ReturnType<ReviewIntegrationsTransport["resolve"]>>
    }
  | { status: "no-proven-integration" }
  | { status: "comparison-unavailable" }

/** Find the newest proven corrective landing, never substituting a worker artifact. */
export async function findCorrectiveIntegration(input: {
  transport: ReviewIntegrationsTransport
  taskID: string
  signal: AbortSignal
}): Promise<CorrectiveIntegrationSelection> {
  const candidates = await provenCandidates(input)
  const result = await resolveNewestAvailable(input, candidates)
  if (result) return { status: "available", result }
  return candidates.length
    ? { status: "comparison-unavailable" }
    : { status: "no-proven-integration" }
}

/** Open the retained actual target comparison for an already linked correction task. */
export async function navigateToCorrectiveIntegration(input: {
  transport: ReviewIntegrationsTransport
  taskID: string
  projectDirectory: string
  threadID: string
  signal: AbortSignal
  openReview(target: ReviewOpenRequest): void
}): Promise<string | undefined> {
  try {
    const selection = await findCorrectiveIntegration(input)
    if (selection.status === "no-proven-integration")
      return "No proven landed integration is available for this correction task."
    if (selection.status === "comparison-unavailable")
      return "The corrective integration has no retained target comparison."
    const { comparison } = selection.result
    input.openReview({
      projectDirectory: input.projectDirectory,
      taskID: input.taskID,
      reference: comparison.taskReference,
      request: {
        mode: comparison.identity.mode,
        comparisonID: comparison.identity.comparisonID,
      },
      comparisonID: comparison.identity.comparisonID,
      threadID: input.threadID,
      pinned: true,
    })
    return undefined
  } catch (error) {
    return `Could not open corrective integration: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function provenCandidates(input: {
  transport: ReviewIntegrationsTransport
  taskID: string
  signal: AbortSignal
}) {
  const candidates: CodeReviewIntegration[] = []
  const cursors = new Set<string>()
  let cursor: Awaited<ReturnType<ReviewIntegrationsTransport["list"]>>["nextCursor"] = null
  let pages = 0
  for (;;) {
    input.signal.throwIfAborted()
    if (++pages > 200)
      throw new Error("Corrective integration history exceeds the navigation limit.")
    const page = await input.transport.list(input.taskID, cursor, input.signal)
    candidates.push(...page.integrations.filter(hasProvenRange))
    cursor = page.nextCursor
    if (!cursor) break
    assertCursorAdvances(cursors, cursor)
  }
  return candidates
}

async function resolveNewestAvailable(
  input: {
    transport: ReviewIntegrationsTransport
    taskID: string
    signal: AbortSignal
  },
  candidates: readonly CodeReviewIntegration[],
) {
  for (let index = candidates.length - 1; index >= 0; index--) {
    input.signal.throwIfAborted()
    const candidate = candidates[index]!
    const result = await input.transport.resolve(input.taskID, candidate.id, input.signal)
    if (result.comparison.available) return result
  }
  return undefined
}

function hasProvenRange(integration: CodeReviewIntegration) {
  return (
    integration.target !== null &&
    integration.lineage === "proven" &&
    Boolean(integration.targetBeforeRevision) &&
    Boolean(integration.targetAfterRevision)
  )
}

function assertCursorAdvances(
  cursors: Set<string>,
  cursor: NonNullable<Awaited<ReturnType<ReviewIntegrationsTransport["list"]>>["nextCursor"]>,
) {
  const key = `${cursor.createdAt}\u0000${cursor.integrationID}`
  if (cursors.has(key)) throw new Error("Corrective integration paging did not advance.")
  cursors.add(key)
}
