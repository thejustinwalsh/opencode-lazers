import {
  CodeReviewIntegratedComparisonSchema,
  CodeReviewIntegrations,
  CodeReviewIntegrationsListOutputSchema,
  CodeReviewIntegrationTargetSchema,
  CodeReviewIntegrationSchema,
  type CodeReviewIntegration,
  type CodeReviewIntegrationTarget,
  type CodeReviewIntegratedComparison,
} from "../../../../../src/code-review/integrations/contract.ts"
import type { IntegrationCursor } from "../../../../../src/code-review/integrations/store.ts"
import { Streams } from "../../../../../src/streams/contract.ts"
import { rpcStreamsTransport, type StreamsRpc } from "../../../../../src/streams/gui.ts"
import { integrationWindowRef } from "../../../../../src/streams/sources/code-review-integrations-ref.ts"
import { PagedStreamReader } from "../paged-stream.ts"

type CallOptions = { signal: AbortSignal; location: { directory: string } }
type IntegrationRpc = {
  baseline(input: unknown, options: CallOptions): Promise<unknown>
  planTarget(input: unknown, options: CallOptions): Promise<unknown>
  list(input: unknown, options: CallOptions): Promise<unknown>
  resolve(input: unknown, options: CallOptions): Promise<unknown>
}

export type IntegrationPage = ReturnType<typeof CodeReviewIntegrationsListOutputSchema.parse>

export interface ReviewIntegrationsTransport {
  baseline(
    taskID: string,
    comparisonID: string,
    signal: AbortSignal,
  ): Promise<CodeReviewIntegration | null>
  pages(
    taskID: string,
    signal: AbortSignal,
    pageSize?: number,
  ): PagedStreamReader<
    { scope: { kind: "project" | "session"; sessionID: string }; taskID: string },
    typeof integrationWindowRef.columns
  >
  planTarget(
    taskID: string,
    planID: string,
    signal: AbortSignal,
  ): Promise<CodeReviewIntegrationTarget | null>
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
    async baseline(taskID, comparisonID, signal) {
      const integration = CodeReviewIntegrationSchema.nullable().parse(
        await rpc().baseline({ sessionID: input.sessionID, taskID, comparisonID }, options(signal)),
      )
      signal.throwIfAborted()
      if (
        integration &&
        (integration.taskID !== taskID ||
          (integration.target && integration.target.projectID !== input.projectID))
      )
        throw new Error("The server returned an integration outside the selected task.")
      return integration
    },
    pages(taskID, signal, pageSize = 50) {
      const streams = rpcStreamsTransport(
        () => input.client.rpc(Streams) as unknown as StreamsRpc,
        AbortSignal.any([signal, input.signal]),
        { location: { directory: input.projectDirectory } },
      )
      return new PagedStreamReader(
        streams,
        integrationWindowRef,
        { taskID, scope: { kind: "session", sessionID: input.sessionID } },
        "created",
        pageSize,
        signal,
      )
    },
    async planTarget(taskID, planID, signal) {
      const target = CodeReviewIntegrationTargetSchema.nullable().parse(
        await rpc().planTarget({ sessionID: input.sessionID, taskID, planID }, options(signal)),
      )
      signal.throwIfAborted()
      if (target && target.projectID !== input.projectID)
        throw new Error("The server returned a target outside the selected project.")
      return target
    },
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
