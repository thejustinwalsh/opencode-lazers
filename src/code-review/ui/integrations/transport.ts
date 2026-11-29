import {
  CodeReviewIntegratedComparisonSchema,
  CodeReviewIntegrations,
  CodeReviewIntegrationsListOutputSchema,
  type CodeReviewIntegratedComparison,
} from "../../integrations/contract.ts"
import type { IntegrationCursor } from "../../integrations/store.ts"

type CallOptions = { signal: AbortSignal; location: { directory: string } }
type IntegrationRpc = {
  list(input: unknown, options: CallOptions): Promise<unknown>
  resolve(input: unknown, options: CallOptions): Promise<unknown>
}

export type IntegrationPage = ReturnType<typeof CodeReviewIntegrationsListOutputSchema.parse>

export interface ReviewIntegrationsTransport {
  list(
    taskID: string,
    cursor: IntegrationCursor | null,
    signal: AbortSignal,
  ): Promise<IntegrationPage>
  resolve(
    taskID: string,
    integrationID: string,
    signal: AbortSignal,
  ): Promise<CodeReviewIntegratedComparison>
}

/** Native integration reads preserve the exact landed target range and its source lineage. */
export function rpcIntegrationTransport(input: {
  client: { rpc(contract: unknown): unknown }
  sessionID: string
  projectID: string
  projectDirectory: string
  signal: AbortSignal
}): ReviewIntegrationsTransport {
  const options = (signal: AbortSignal): CallOptions => ({
    signal: AbortSignal.any([signal, input.signal]),
    location: { directory: input.projectDirectory },
  })
  const rpc = () => input.client.rpc(CodeReviewIntegrations) as unknown as IntegrationRpc
  return {
    async list(taskID, cursor, signal) {
      const page = CodeReviewIntegrationsListOutputSchema.parse(
        await rpc().list(
          {
            sessionID: input.sessionID,
            taskID,
            limit: 50,
            ...(cursor ? { cursor } : {}),
          },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      return page
    },
    async resolve(taskID, integrationID, signal) {
      const result = CodeReviewIntegratedComparisonSchema.parse(
        await rpc().resolve({ sessionID: input.sessionID, taskID, integrationID }, options(signal)),
      )
      signal.throwIfAborted()
      const { integration, comparison } = result
      if (
        comparison.identity.projectID !== input.projectID ||
        comparison.identity.taskID !== taskID ||
        integration.taskID !== taskID ||
        integration.id !== integrationID ||
        (comparison.available &&
          (comparison.identity.baseRevision !== integration.targetBeforeRevision ||
            comparison.identity.headRevision !== integration.targetAfterRevision))
      )
        throw new Error("The server returned a comparison outside the selected landed range.")
      return result
    },
  }
}
