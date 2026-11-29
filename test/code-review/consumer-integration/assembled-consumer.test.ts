import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { rmSync } from "node:fs"
import { registerCodeReview } from "../../../src/code-review/comparisons/rpc.ts"
import { CodeReviewStore } from "../../../src/code-review/comparisons/store.ts"
import {
  makeCodeReviewFixture,
  type CodeReviewFixtureResources,
} from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewIntegrationSchema } from "../../../src/code-review/integrations/contract.ts"
import { prepareIntegrationComparison } from "../../../src/code-review/integrations/comparison.ts"
import { registerCodeReviewIntegrations } from "../../../src/code-review/integrations/rpc.ts"
import { CodeReviewIntegrationStore } from "../../../src/code-review/integrations/store.ts"
import { CodeReviewIntegrationTargetStore } from "../../../src/code-review/integrations/target-store.ts"
import { registerCodeReviewDiscussions } from "../../../src/code-review/discussions/rpc.ts"
import { exactSymbolForRange } from "../../../src/code-review/ui/sections/loading.ts"
import { sectionAnnotationLabel } from "../../../src/code-review/ui/sections/annotations.ts"
import { rpcReviewTransport } from "../../../src/code-review/ui/transport.ts"
import { ReviewSession } from "../../../src/code-review/ui/session.ts"
import type { ReviewItem } from "../../../src/code-review/ui/renderer/code-view.tsx"
import { findCorrectiveIntegration } from "../../../src/code-review/ui/discussions/correction-navigation.ts"
import { createStreamsService } from "../../../src/streams/rpc.ts"
import { readerPool } from "../../../src/streams/pool.ts"
import type { ReaderPool } from "../../../src/streams/pool.ts"
import { Streams } from "../../../src/streams/contract.ts"
import type { StreamsService } from "../../../src/streams/rpc.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const pools: ReaderPool[] = []
const streamServices: StreamsService[] = []
const sessionID = "ses_review"
const batchTaskID = "66666666-6666-4666-8666-666666666666"

type Handler = (input: unknown) => unknown

function setupNativeConsumers(fixture: ReturnType<typeof makeCodeReviewFixture>) {
  const handlers = new Map<string, Record<string, Handler>>()
  const context = {
    rpc: {
      register: (definition: unknown, methods: object) => {
        handlers.set((definition as { id: string }).id, methods as Record<string, Handler>)
        return Effect.succeed({ events: { emit: () => Effect.void } })
      },
    },
    session: {
      get: ({ sessionID: id }: { sessionID: string }) =>
        Effect.succeed({ id, projectID: "project", agent: "architect", time: {} }),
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
  pools.push(pool)
  const streams = createStreamsService({
    pool,
    changed: () => {},
    context: {
      projectID: "project",
      projectDirectory: fixture.projectDirectory,
      projectIds: (id) => [id],
      assertRead: async (id) => {
        if (id !== sessionID) throw new Error("The test session cannot read this project")
      },
      read: (read) => fixture.repository.read(read),
    },
  })
  streamServices.push(streams)
  const streamRpc = {
    open: (input: Parameters<typeof streams.open>[0]) => streams.open(input),
    slide: (input: Parameters<typeof streams.slide>[0]) => streams.slide(input),
    seek: (input: Parameters<typeof streams.seek>[0]) => streams.seek(input),
    read: (input: Parameters<typeof streams.read>[0]) => streams.read(input),
    touch: (input: Parameters<typeof streams.touch>[0]) => streams.touch(input),
    close: (input: Parameters<typeof streams.close>[0]) => streams.close(input),
    events: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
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
    sessionID,
    projectID: "project",
    projectDirectory: fixture.projectDirectory,
    signal: new AbortController().signal,
  })
  return { transport }
}

function prepareLandedComparisons(fixture: ReturnType<typeof makeCodeReviewFixture>) {
  const targetStore = new CodeReviewIntegrationTargetStore(fixture.repository)
  const target = fixture.repository.atomic((db) =>
    targetStore.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [fixture.taskID, batchTaskID],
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
        taskIDs: [fixture.taskID, batchTaskID],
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

afterEach(async () => {
  for (const service of streamServices.splice(0)) service.dispose()
  for (const pool of pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("registered consumers connect actual target ranges, symbols, sections, discussions, and correction landings", async () => {
  const fixture = makeCodeReviewFixture(resources)
  fixture.repository.atomic((db) =>
    db.query("UPDATE runner_plans SET owner=? WHERE id=?").run("ses_owner", fixture.planID),
  )
  const landed = await prepareLandedComparisons(fixture)
  const { transport } = setupNativeConsumers(fixture)
  const signal = new AbortController().signal
  const integrations = transport.integrations!
  const page = await integrations.list(fixture.taskID, null, signal)
  expect(page.integrations.map((integration) => integration.id)).toEqual([
    landed.baseRecord.id,
    landed.headRecord.id,
  ])
  expect(page.integrations[1]).toMatchObject({
    targetBeforeRevision: fixture.first,
    targetAfterRevision: fixture.second,
    sourceArtifactRevision: fixture.first,
    attemptID: fixture.firstAttemptID,
    batch: { taskIDs: [fixture.taskID, batchTaskID] },
    target: {
      pullRequest: {
        number: 42,
        url: "https://example.invalid/pull/42",
      },
    },
  })

  const actual = await integrations.resolve(fixture.taskID, landed.headRecord.id, signal)
  expect(actual.comparison.identity).toMatchObject({
    baseRevision: fixture.first,
    headRevision: fixture.second,
  })
  expect(actual.integration.sourceArtifactRevision).not.toBe(actual.integration.targetAfterRevision)

  const baseReviewed = await transport.markReviewed(landed.base.comparison, "review-base", signal)
  const headReviewed = await transport.markReviewed(landed.head.comparison, "review-head", signal)
  const pairComparison = await transport.resolve(
    {
      taskID: fixture.taskID,
      mode: "since",
      baseComparisonID: baseReviewed.comparisonID,
      headComparisonID: headReviewed.comparisonID,
    },
    signal,
  )
  expect(pairComparison.identity).toMatchObject({
    baseRevision: fixture.first,
    headRevision: fixture.second,
  })
  const pairRequest = {
    taskID: fixture.taskID,
    mode: "since" as const,
    baseComparisonID: baseReviewed.comparisonID,
    headComparisonID: headReviewed.comparisonID,
  }
  const storedHeadIntegration = fixture.repository.read(
    (db) =>
      db
        .query<{ integration_json: string }, [string, string]>(
          `SELECT integration_json FROM code_review_integrations
         WHERE project_directory=? AND integration_id=?`,
        )
        .get(fixture.projectDirectory, landed.headRecord.id)!.integration_json,
  )
  const storedHead = JSON.parse(storedHeadIntegration) as Record<string, unknown>
  const updateHeadIntegration = (integration: Record<string, unknown>) =>
    fixture.repository.atomic((db) =>
      db
        .query(
          `UPDATE code_review_integrations SET integration_json=?
           WHERE project_directory=? AND integration_id=?`,
        )
        .run(JSON.stringify(integration), fixture.projectDirectory, landed.headRecord.id),
    )
  await updateHeadIntegration({ ...storedHead, lineage: "uncertain" })
  await expect(transport.resolve(pairRequest, signal)).rejects.toThrow(
    "recorded target progression",
  )
  await updateHeadIntegration({ ...storedHead, targetBeforeRevision: fixture.base })
  await expect(transport.resolve(pairRequest, signal)).rejects.toThrow(
    "recorded target progression",
  )
  await updateHeadIntegration({
    ...storedHead,
    target: {
      ...(storedHead.target as Record<string, unknown>),
      id: "55555555-5555-4555-8555-555555555555",
    },
  })
  await expect(transport.resolve(pairRequest, signal)).rejects.toThrow(
    "recorded target progression",
  )
  await updateHeadIntegration(storedHead)

  const reviewSession = new ReviewSession(transport, actual.comparison, signal)
  const projectedItems: ReviewItem[] = []
  reviewSession.onItem = (item) => projectedItems.push(item)
  await reviewSession.load()
  await reviewSession.ensure("src/a.ts")
  expect(reviewSession.view("src/a.ts")).toMatchObject({
    phase: "ready",
    sectionState: "ready",
  })
  const item = projectedItems.find((candidate) => candidate.id === "src/a.ts")
  expect(item?.annotations).toHaveLength(2)
  const symbolAnnotations = item!
    .annotations!.map((entry) => entry.metadata)
    .filter((annotation) => annotation.sectionKind === "symbol")
  expect(symbolAnnotations).toHaveLength(2)
  expect(symbolAnnotations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "answer",
        side: "base",
        sourcePath: "src/a.ts",
        range: expect.objectContaining({ startLine: 1, endLine: 1 }),
      }),
      expect.objectContaining({
        name: "answer",
        side: "head",
        sourcePath: "src/a.ts",
        range: expect.objectContaining({ startLine: 1, endLine: 1 }),
      }),
    ]),
  )
  expect(sectionAnnotationLabel(symbolAnnotations[1]!)).toContain("answer")

  const source = fixture.resolver.sourceIdentity(actual.comparison, "head", "src/a.ts")
  const sourceWindow = await transport.source(source, 1, 1, signal)
  const range = {
    startLine: 1,
    endLine: 1,
    startCol: 0,
    endCol: sourceWindow.text.trimEnd().length,
  }
  const symbol = await exactSymbolForRange(transport, source, range, signal)
  expect(symbol).toMatchObject({
    name: "answer",
    kind: "const",
  })
  expect(typeof symbol?.textHash).toBe("string")
  expect(typeof symbol?.producerVersion).toBe("string")

  const discussions = transport.discussions!
  const thread = await discussions.createThread(
    { source, range, ...(symbol ? { symbol } : {}), requestID: "thread-answer" },
    signal,
  )
  expect(
    await discussions.createThread(
      { source, range, ...(symbol ? { symbol } : {}), requestID: "thread-answer" },
      signal,
    ),
  ).toEqual(thread)
  const siblingThread = await discussions.createThread(
    {
      source,
      range: { ...range, startCol: 7, endCol: 13 },
      requestID: "thread-sibling",
    },
    signal,
  )

  const threadReader = discussions.threads(fixture.taskID, source.comparisonID, signal, 1)
  try {
    const firstThreads = await threadReader.next()
    const secondThreads = await threadReader.next()
    expect(firstThreads.rows).toHaveLength(1)
    expect(firstThreads.hasMore).toBe(true)
    expect(secondThreads.rows).toHaveLength(1)
    expect(
      new Set([...firstThreads.rows, ...secondThreads.rows].map((row) => String(row.thread_id))),
    ).toEqual(new Set([thread.id, siblingThread.id]))
  } finally {
    await threadReader.close()
  }

  await discussions.appendComment(thread.id, "First durable comment", "comment-one", signal)
  await discussions.appendComment(thread.id, "Second durable comment", "comment-two", signal)
  const commentReader = discussions.comments(thread.id, signal, 1)
  try {
    const firstComments = await commentReader.next()
    const secondComments = await commentReader.next()
    expect(firstComments.rows).toHaveLength(1)
    expect(firstComments.hasMore).toBe(true)
    expect(secondComments.rows).toHaveLength(1)
  } finally {
    await commentReader.close()
  }

  const resolved = await discussions.setThreadState(
    thread.id,
    "resolved",
    thread.revision,
    "resolve-thread",
    signal,
  )
  expect(resolved).toMatchObject({ status: "updated", thread: { state: "resolved", revision: 2 } })
  const conflict = await discussions.setThreadState(
    thread.id,
    "open",
    thread.revision,
    "stale-reopen",
    signal,
  )
  expect(conflict).toMatchObject({
    status: "conflict",
    current: { state: "resolved", revision: 2 },
  })
  const reopened = await discussions.setThreadState(thread.id, "open", 2, "reopen-thread", signal)
  expect(reopened).toMatchObject({ status: "updated", thread: { state: "open", revision: 3 } })

  const draft = await discussions.prepareDraft(thread.id, "ask", signal)
  expect(draft.session).toEqual({ status: "available", sessionID: "ses_owner" })
  expect(draft.reference.href).toBe(
    `.lazers/tasks/70726f6a656374/${fixture.repository.referenceFor(fixture.taskID)}?review=${thread.id}&comparison=${source.comparisonID}`,
  )
  expect(draft.quote).toBe(sourceWindow.text.trimEnd())

  const located = await discussions.locateThread(
    thread.id,
    actual.comparison.identity.comparisonID,
    signal,
  )
  expect(located).toMatchObject({ status: "located", source, range })

  const corrective = await findCorrectiveIntegration({
    transport: integrations,
    taskID: fixture.taskID,
    signal,
  })
  expect(corrective).toMatchObject({
    status: "available",
    result: {
      integration: { id: landed.headRecord.id, lineage: "proven" },
      comparison: {
        available: true,
        identity: {
          baseRevision: fixture.first,
          headRevision: fixture.second,
        },
      },
    },
  })
})
