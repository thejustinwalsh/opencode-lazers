import { deepStrictEqual } from "node:assert"
import {
  CodeReview,
  CodeReviewSectionPageSchema,
  type CodeReviewSectionPage,
  type CodeReviewSectionsInput,
  type CodeReviewMode,
  type CodeReviewSide,
  type CodeReviewSourceIdentity,
  type CodeReviewSourceWindow,
  type CodeReviewComparison,
  type CodeReviewReviewedBaseline,
} from "../../../../src/code-review/contract.ts"
import { Streams } from "../../../../src/streams/contract.ts"
import { readFrame } from "../../../../src/streams/frame.ts"
import {
  base64ToBytes,
  rpcStreamsTransport,
  type StreamsRpc,
  type StreamsTransport,
} from "../../../../src/streams/gui.ts"
import { streamColumns } from "../../../../src/streams/source.ts"
import { codeReviewFilesRef } from "../../../../src/streams/sources/code-review-ref.ts"
import { checkedComparison } from "./adapters/comparison.ts"
import {
  rpcIntegrationTransport,
  type ReviewIntegrationsTransport,
} from "./integrations/transport.ts"
type FileRow = Record<string, unknown>
export type ResolveRequest = {
  taskID: string
  mode: CodeReviewMode
  planID?: string
  attemptID?: string
  baseAttemptID?: string
  headAttemptID?: string
  baseComparisonID?: string
  headComparisonID?: string
  comparisonID?: string
}
export interface ReviewTransport {
  resolve(request: ResolveRequest, signal: AbortSignal): Promise<CodeReviewComparison>
  source(
    source: CodeReviewSourceIdentity,
    startLine: number,
    endLine: number,
    signal: AbortSignal,
  ): Promise<CodeReviewSourceWindow>
  /** Pages one side's rows in path order until the cursor is exhausted. */
  files(
    request: { comparisonID: string; side: CodeReviewSide; changedOnly: boolean },
    onPage: (rows: FileRow[]) => void,
    signal: AbortSignal,
  ): Promise<void>
  markReviewed(
    comparison: CodeReviewComparison,
    requestID: string,
    signal: AbortSignal,
  ): Promise<CodeReviewReviewedBaseline>
  sections?(
    input: Pick<
      CodeReviewSectionsInput,
      "comparisonID" | "path" | "previousPath" | "baseSide" | "headSide"
    >,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<CodeReviewSectionPage>
  integrations?: ReviewIntegrationsTransport
}
const FILE_PAGE = 200

type RpcClient = { rpc(contract: unknown): unknown }
type CallOptions = { signal: AbortSignal; location: { directory: string } }
type ReviewRpc = {
  sections(input: unknown, options: CallOptions): Promise<CodeReviewSectionPage>
  resolve(input: unknown, options: CallOptions): Promise<CodeReviewComparison>
  source(input: unknown, options: CallOptions): Promise<CodeReviewSourceWindow>
  markReviewed(input: unknown, options: CallOptions): Promise<CodeReviewReviewedBaseline>
}

/** Reads every page of one source through a stream: open, slide by a page, close. */
export async function readAllPages<F>(
  transport: StreamsTransport,
  source: typeof codeReviewFilesRef,
  filter: F,
  order: string,
  page: number,
  onPage: (rows: FileRow[]) => void,
  signal: AbortSignal,
) {
  const stream = `review-${crypto.randomUUID()}`
  const columns = streamColumns(source, page)
  const decode = (data: string) => {
    const bytes = base64ToBytes(data)
    const frame = readFrame(bytes.buffer, bytes.byteOffset, columns)
    const rows = Array.from({ length: frame.header.count }, (_, index) => {
      const row = frame.row(index) as Record<string, unknown>
      return Object.fromEntries(Object.keys(columns).map((name) => [name, row[name]]))
    })
    return { rows, after: frame.header.after }
  }
  try {
    let current = decode(
      (await transport.open({ stream, source: source.name, filter, order, window: page })).data,
    )
    for (;;) {
      signal.throwIfAborted()
      onPage(current.rows)
      if (current.after === 0 || current.rows.length === 0) return
      current = decode((await transport.slide(stream, current.rows.length)).data)
    }
  } finally {
    await transport.close(stream).catch(() => {})
  }
}
export function rpcReviewTransport(input: {
  client: RpcClient
  sessionID: string
  projectID: string
  projectDirectory: string
  signal: AbortSignal
}): ReviewTransport {
  const location = { directory: input.projectDirectory }
  const review = () => input.client.rpc(CodeReview) as unknown as ReviewRpc
  const options = (signal: AbortSignal): CallOptions => ({
    signal: AbortSignal.any([signal, input.signal]),
    location,
  })
  const streams = (signal: AbortSignal) =>
    rpcStreamsTransport(
      () => input.client.rpc(Streams) as unknown as StreamsRpc,
      AbortSignal.any([signal, input.signal]),
      { location },
    )
  const scope = { kind: "session" as const, sessionID: input.sessionID }
  const result: ReviewTransport = {
    async resolve(request, signal) {
      const comparison = await review().resolve(
        { sessionID: input.sessionID, ...request },
        options(signal),
      )
      signal.throwIfAborted()
      return checkedComparison(comparison, request, input.projectID)
    },
    source: (source, startLine, endLine, signal) =>
      review().source({ sessionID: input.sessionID, source, startLine, endLine }, options(signal)),
    files: (request, onPage, signal) =>
      readAllPages(
        streams(signal),
        codeReviewFilesRef,
        {
          comparisonID: request.comparisonID,
          side: request.side,
          scope,
          ...(request.changedOnly ? { changedOnly: true } : {}),
        },
        "path",
        FILE_PAGE,
        onPage,
        signal,
      ),
    async markReviewed(comparison, requestID, signal) {
      const baseline = await review().markReviewed(
        {
          sessionID: input.sessionID,
          comparisonID: comparison.identity.comparisonID,
          requestID,
        },
        options(signal),
      )
      deepStrictEqual(baseline.identity, comparison.identity)
      return baseline
    },
    async sections(request, cursor, signal) {
      const page = CodeReviewSectionPageSchema.parse(
        await review().sections(
          {
            sessionID: input.sessionID,
            ...request,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          },
          options(signal),
        ),
      )
      signal.throwIfAborted()
      if (page.comparison.comparisonID !== request.comparisonID)
        throw new Error("The server returned sections for another comparison.")
      return page
    },
  }
  result.integrations = rpcIntegrationTransport(input)
  return result
}
