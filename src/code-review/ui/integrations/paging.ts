import type { CodeReviewIntegration } from "../../integrations/contract.ts"
import type { ReviewIntegrationsTransport } from "./transport.ts"

export type IntegrationPageResult =
  | {
      status: "page"
      integrations: CodeReviewIntegration[]
      nextCursor: Awaited<ReturnType<ReviewIntegrationsTransport["list"]>>["nextCursor"]
    }
  | { status: "stale" }
  | { status: "error"; message: string }

/** Read a page only while its task and transport still own the visible list. */
export async function loadIntegrationPage(input: {
  transport: ReviewIntegrationsTransport
  taskID: string
  cursor: NonNullable<Awaited<ReturnType<ReviewIntegrationsTransport["list"]>>["nextCursor"]>
  signal: AbortSignal
  isCurrent(): boolean
  existing(): readonly CodeReviewIntegration[]
}): Promise<IntegrationPageResult> {
  try {
    const page = await input.transport.list(input.taskID, input.cursor, input.signal)
    input.signal.throwIfAborted()
    if (!input.isCurrent()) return { status: "stale" }
    const existing = input.existing()
    return {
      status: "page",
      integrations: mergeIntegrationPage(existing, page.integrations).slice(existing.length),
      nextCursor: page.nextCursor,
    }
  } catch (error) {
    if (input.signal.aborted) return { status: "stale" }
    return { status: "error", message: error instanceof Error ? error.message : String(error) }
  }
}

export function mergeIntegrationPage(
  existing: readonly CodeReviewIntegration[],
  incoming: readonly CodeReviewIntegration[],
): CodeReviewIntegration[] {
  const seen = new Set(existing.map((integration) => integration.id))
  return [
    ...existing,
    ...incoming.filter((integration) => {
      if (seen.has(integration.id)) return false
      seen.add(integration.id)
      return true
    }),
  ]
}
