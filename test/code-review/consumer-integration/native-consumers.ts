import { Effect } from "effect"
import type { CodeReviewFixture } from "../../../src/code-review/analysis/test-fixture.ts"
import { registerCodeReview } from "../../../src/code-review/comparisons/rpc.ts"
import { CodeReviewStore } from "../../../src/code-review/comparisons/store.ts"
import { registerCodeReviewDiscussions } from "../../../src/code-review/discussions/rpc.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { prepareIntegrationComparison } from "../../../src/code-review/integrations/comparison.ts"
import { registerCodeReviewIntegrations } from "../../../src/code-review/integrations/rpc.ts"
import { CodeReviewIntegrationStore } from "../../../src/code-review/integrations/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../../src/code-review/integrations/target-store.ts"
import { rpcReviewTransport } from "../../../src/code-review/ui/transport.ts"
import type { ReviewTransport } from "../../../src/code-review/ui/transport.ts"
import { createStreamsService, UnknownStreamError } from "../../../src/streams/rpc.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"
import { readerPool } from "../../../src/streams/pool.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import { Streams } from "../../../src/streams/contract.ts"

const nativeReviewSessionID = "ses_review"
export const nativeBatchTaskID = "66666666-6666-4666-8666-666666666666"

export type NativeConsumerResources = {
  pools: ReaderPool[]
  streamServices: StreamsService[]
}

type Handler = (input: unknown) => unknown

export function prepareLandedComparisons(fixture: CodeReviewFixture) {
  const targetStore = new CodeReviewIntegrationTargetStore(fixture.repository)
  const target = fixture.repository.atomic((db) =>
    targetStore.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [fixture.taskID, nativeBatchTaskID],
      branch: "feature/changes",
      baseBranch: "main",
      baseRevision: fixture.base,
      expectedHead: fixture.second,
      currentHead: fixture.second,
      pullRequest: {
        id: "pr-42",
        number: 42,
        url: "https://example.invalid/pull/42",
        title: "Changes",
      },
      now: 10,
    }),
  )
  const baseIntegrationID = "22222222-2222-4222-8222-222222222222"
  const headIntegrationID = "33333333-3333-4333-8333-333333333333"
  const basePrepared = prepareIntegrationComparison({
    repository: fixture.repository,
    projectID: "project",
    integrationID: baseIntegrationID,
    taskID: fixture.taskID,
    planID: fixture.planID,
    attemptID: fixture.firstAttemptID,
    baseRevision: fixture.base,
    headRevision: fixture.first,
    capturedAt: 11,
  })
  const headPrepared = prepareIntegrationComparison({
    repository: fixture.repository,
    projectID: "project",
    integrationID: headIntegrationID,
    taskID: fixture.taskID,
    planID: fixture.planID,
    attemptID: fixture.firstAttemptID,
    baseRevision: fixture.first,
    headRevision: fixture.second,
    capturedAt: 12,
  })

  return Promise.all([basePrepared, headPrepared]).then(([base, head]) => {
    const comparisons = new CodeReviewStore(fixture.repository)
    const integrations = new CodeReviewIntegrationStore(fixture.repository)
    const baseRecord = CodeReviewIntegrationSchema.parse({
      id: baseIntegrationID,
      target: target.target,
      taskID: fixture.taskID,
      planID: fixture.planID,
      attemptID: fixture.firstAttemptID,
      sourceBaseRevision: fixture.base,
      sourceArtifactRevision: fixture.first,
      sourceWorkspaceID: fixture.workerWorkspace,
      targetBeforeRevision: fixture.base,
      targetAfterRevision: fixture.first,
      landedCommits: [fixture.first],
      proofID: "proof:initial-landing",
      lineage: "proven",
      batch: null,
      createdAt: 11,
    })
    const headRecord = CodeReviewIntegrationSchema.parse({
      id: headIntegrationID,
      target: target.target,
      taskID: fixture.taskID,
      planID: fixture.planID,
      attemptID: fixture.firstAttemptID,
      sourceBaseRevision: fixture.base,
      sourceArtifactRevision: fixture.first,
      sourceWorkspaceID: fixture.workerWorkspace,
      targetBeforeRevision: fixture.first,
      targetAfterRevision: fixture.second,
      landedCommits: [fixture.second],
      proofID: "proof:conflict-resolution",
      lineage: "proven",
      batch: {
        batchID: "44444444-4444-4444-8444-444444444444",
        taskIDs: [fixture.taskID, nativeBatchTaskID],
      },
      createdAt: 12,
    })
    fixture.repository.atomic((db) => {
      for (const prepared of [base, head])
        comparisons.persistIn(db, prepared.comparison, prepared.files, prepared.blobs)
      integrations.recordIntegrationIn(db, baseRecord, base.comparison.identity.comparisonID)
      integrations.recordIntegrationIn(db, headRecord, head.comparison.identity.comparisonID)
    })
    return { base, head, baseRecord, headRecord }
  })
}

/** Register the real review, integration, discussion, and stream contracts for consumer tests. */
export function setupNativeConsumers(
  fixture: CodeReviewFixture,
  resources: NativeConsumerResources,
  changed: (stream: string, seq: number) => void = () => {},
): {
  transport: ReviewTransport
  streams: StreamsService
  pool: ReaderPool
  client: { rpc(contract: unknown): unknown }
} {
  const handlers = new Map<string, Record<string, Handler>>()
  const context = {
    rpc: {
      register: (definition: unknown, methods: object) => {
        handlers.set((definition as { id: string }).id, methods as Record<string, Handler>)
        return Effect.succeed({ events: { emit: () => Effect.void } })
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, projectID: "project", agent: "architect", time: {} }),
    },
    permission: { assert: () => Effect.void },
  }
  const ready = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registerCodeReview(context as never, fixture.repository, fixture.runner, "project")
        yield* registerCodeReviewIntegrations(
          context as never,
          fixture.repository,
          fixture.runner,
          "project",
        )
        yield* registerCodeReviewDiscussions(
          context as never,
          fixture.repository,
          fixture.runner,
          "project",
        )
      }),
    ),
  )

  const pool = readerPool(fixture.databasePath, { workers: 1 })
  resources.pools.push(pool)
  const subscribers = new Set<(event: { stream: string; seq: number }) => void>()
  const streams = createStreamsService({
    pool,
    changed: (stream, seq) => {
      changed(stream, seq)
      for (const push of subscribers) push({ stream, seq })
    },
    context: {
      projectID: "project",
      projectDirectory: fixture.projectDirectory,
      projectIds: (id) => [id],
      assertRead: async (id) => {
        if (id !== nativeReviewSessionID)
          throw new Error("The test session cannot read this project")
      },
      read: (read) => fixture.repository.read(read),
    },
  })
  resources.streamServices.push(streams)
  // As `registerStreams` reports a stream the service no longer holds.
  const typed = async <T>(call: () => Promise<T>) => {
    try {
      return await call()
    } catch (error) {
      if (error instanceof UnknownStreamError) Object.assign(error, { type: "unknown_stream" })
      throw error
    }
  }
  const streamRpc = {
    open: (input: Parameters<typeof streams.open>[0]) => streams.open(input),
    slide: (input: Parameters<typeof streams.slide>[0]) => typed(async () => streams.slide(input)),
    seek: (input: Parameters<typeof streams.seek>[0]) => typed(async () => streams.seek(input)),
    read: (input: Parameters<typeof streams.read>[0]) => typed(async () => streams.read(input)),
    touch: (input: Parameters<typeof streams.touch>[0]) => streams.touch(input),
    close: (input: Parameters<typeof streams.close>[0]) => streams.close(input),
    events: {
      subscribe: (_name: "changed", options: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          const queue: Array<{ stream: string; seq: number }> = []
          let wake = () => {}
          const push = (event: { stream: string; seq: number }) => {
            queue.push(event)
            wake()
          }
          const ended = () => wake()
          subscribers.add(push)
          options.signal.addEventListener("abort", ended, { once: true })
          try {
            while (!options.signal.aborted) {
              const event = queue.shift()
              if (event) yield { data: event }
              else await new Promise<void>((resolve) => (wake = resolve))
            }
          } finally {
            subscribers.delete(push)
            options.signal.removeEventListener("abort", ended)
          }
        },
      }),
    },
  }
  const client = {
    rpc(contract: unknown) {
      const id = (contract as { id: string }).id
      if (id === Streams.id) return streamRpc
      return new Proxy(
        {},
        {
          get: (_target, method) => async (input: unknown) => {
            await ready
            const handler = handlers.get(id)?.[String(method)]
            if (!handler)
              throw new Error(`No native consumer RPC registered for ${id}.${String(method)}`)
            return Effect.runPromise(handler(input) as never)
          },
        },
      )
    },
  }
  const transport = rpcReviewTransport({
    client,
    sessionID: nativeReviewSessionID,
    projectID: "project",
    projectDirectory: fixture.projectDirectory,
    signal: new AbortController().signal,
  })
  return { transport, streams, pool, client }
}
