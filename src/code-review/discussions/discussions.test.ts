import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { rmSync } from "node:fs"
import { CodeReviewDiscussionStore } from "./store.ts"
import { registerCodeReviewDiscussions } from "./rpc.ts"
import { registerReadReviewTool } from "./read-tool.ts"
import { makeCodeReviewFixture, type CodeReviewFixtureResources } from "../analysis/test-fixture.ts"
import {
  codeReviewCommentsSource,
  codeReviewThreadsSource,
} from "../../streams/sources/code-review-discussions.ts"
import {
  codeReviewCommentsRef,
  codeReviewThreadsRef,
} from "../../streams/sources/code-review-discussions-ref.ts"
import { readerPool, type ReaderPool } from "../../streams/pool.ts"
import { openStream } from "../../streams/client.ts"
import { makeCodeReviewReference } from "./links.ts"
import { CodeReviewIntegrationStore } from "../integrations/store.ts"
import { CodeReviewIntegrationSchema } from "../integrations/contract.ts"
import { CodeReviewIntegrationTargetStore } from "../integrations/target-store.ts"
import { CodeReviewComparisonSchema } from "../contract.ts"
import { reviewTaskContext } from "./task-context.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
const pools: ReaderPool[] = []
type TestTool = { name: string; execute: (input: unknown, context: unknown) => unknown }
type TestEditor = { add: (tool: TestTool) => void }

function register(fixture: ReturnType<typeof makeCodeReviewFixture>) {
  const handlers = new Map<string, Record<string, (input: unknown) => unknown>>()
  const tools = new Map<string, TestTool>()
  const editor: TestEditor = { add: (tool) => tools.set(tool.name, tool) }
  const context = {
    rpc: {
      register: (definition: unknown, methods: object) => {
        handlers.set(
          (definition as { id: string }).id,
          methods as Record<string, (input: unknown) => unknown>,
        )
        return Effect.succeed({})
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          id: sessionID,
          projectID: sessionID === "ses_foreign" ? "another-project" : "project",
          agent: sessionID === "ses_worker" ? "lazers-implementor" : "architect",
          time: sessionID === "ses_archived" ? { archived: 123 } : {},
        }),
    },
    tool: {
      transform: (callback: (editor: TestEditor) => void) =>
        Effect.sync(() => {
          callback(editor)
          return { dispose: Effect.void }
        }),
    },
    permission: { assert: () => Effect.void },
  }
  const ready = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registerCodeReviewDiscussions(
          context as never,
          fixture.repository,
          fixture.runner,
          "project",
        )
        yield* registerReadReviewTool(
          context as never,
          fixture.repository,
          fixture.runner,
          "project",
        )
      }),
    ),
  )
  const call = async (method: string, input: unknown) => {
    await ready
    const handler = handlers.get("lazers.codeReviewDiscussions")?.[method]
    if (!handler) throw new Error(`Missing CodeReviewDiscussions.${method}`)
    return Effect.runPromise(handler(input) as never)
  }
  return { call, tools }
}

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.close()
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("pinned discussions are durable, redacted, idempotent, and independent from task workflow", async () => {
  const fixture = makeCodeReviewFixture(resources)
  const contextCanary = "sk-proj-1234567890abcdefghijkl"
  const task = fixture.repository.get(fixture.taskID)!
  fixture.repository.atomic((db) =>
    db.query("UPDATE tasks SET body=? WHERE project_directory=? AND id=?").run(
      JSON.stringify({
        ...task,
        proposal: {
          ...task.proposal,
          objective: `${task.proposal.objective}; credential ${contextCanary}`,
        },
      }),
      fixture.projectDirectory,
      fixture.taskID,
    ),
  )
  expect(reviewTaskContext(fixture.repository, fixture.taskID).objective).toContain("[REDACTED]")
  fixture.repository.atomic((db) =>
    db.query("UPDATE runner_plans SET owner=? WHERE id=?").run("ses_owner", fixture.planID),
  )
  const transitionCount = () =>
    fixture.repository.read(
      (db) =>
        db
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM runner_transitions WHERE plan_id=?",
          )
          .get(fixture.planID)!.count,
    )
  const taskStatusBefore = fixture.repository.get(fixture.taskID)!.status
  const transitionsBefore = transitionCount()
  const { call: rpc, tools } = register(fixture)
  const comparison = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: fixture.firstAttemptID } as never,
    new AbortController().signal,
  )
  const source = fixture.resolver.sourceIdentity(comparison, "head", "src/a.ts")
  const selection = "export const answer = 2"
  const createInput = {
    sessionID: "ses_owner",
    source,
    range: { startLine: 1, endLine: 1, startCol: 0, endCol: selection.length },
    comment: "Credential: Bearer abcdefghijklmnop",
    requestID: "thread-create",
  }
  const thread = (await rpc("createThread", createInput)) as {
    id: string
    revision: number
    state: string
    anchor: { excerpt: string; source: typeof source }
    correctionTaskID: string | null
  }
  expect(thread.anchor.excerpt).toBe(selection)
  expect(thread.anchor.source).toEqual(source)
  rmSync(fixture.workerWorkspace, { recursive: true, force: true })
  const replay = await rpc("createThread", createInput)
  expect(replay).toEqual(thread)

  const store = new CodeReviewDiscussionStore(fixture.repository)
  const initial = store.latestComments(thread.id, 20).comments
  expect(initial).toHaveLength(1)
  expect(initial[0]!.body).not.toContain("abcdefghijklmnop")
  expect(initial[0]!.body).toContain("[REDACTED]")
  expect(store.thread(thread.id)).toMatchObject(thread)

  const appended = await rpc("appendComment", {
    sessionID: "ses_owner",
    threadID: thread.id,
    body: "Please review this token: ghp_1234567890abcdefghijkl",
    requestID: "comment-append",
  })
  expect((appended as { body: string }).body).not.toContain("ghp_1234567890abcdefghijkl")
  expect(
    await rpc("appendComment", {
      sessionID: "ses_owner",
      threadID: thread.id,
      body: "Please review this token: ghp_1234567890abcdefghijkl",
      requestID: "comment-append",
    }),
  ).toEqual(appended)

  const resolved = (await rpc("setThreadState", {
    sessionID: "ses_owner",
    threadID: thread.id,
    state: "resolved",
    expectedRevision: 1,
    requestID: "resolve-thread",
  })) as { status: string; thread: { revision: number; state: string } }
  expect(resolved).toEqual({
    status: "updated",
    thread: expect.objectContaining({ revision: 2, state: "resolved" }),
  })
  expect(
    await rpc("setThreadState", {
      sessionID: "ses_owner",
      threadID: thread.id,
      state: "open",
      expectedRevision: 1,
      requestID: "stale-thread-write",
    }),
  ).toEqual({
    status: "conflict",
    current: expect.objectContaining({ revision: 2, state: "resolved" }),
  })
  const reopened = (await rpc("setThreadState", {
    sessionID: "ses_owner",
    threadID: thread.id,
    state: "open",
    expectedRevision: 2,
    requestID: "reopen-thread",
  })) as { status: string; thread: { revision: number } }
  expect(reopened.thread.revision).toBe(3)
  expect(fixture.repository.get(fixture.taskID)!.status).toBe(taskStatusBefore)
  expect(transitionCount()).toBe(transitionsBefore)

  const reference = makeCodeReviewReference({
    threadID: thread.id,
    source,
    range: createInput.range,
    taskReference: fixture.repository.referenceFor(fixture.taskID)!,
  })
  const draft = (await rpc("prepareDraft", {
    sessionID: "ses_worker",
    threadID: thread.id,
    intent: "request-fix",
  })) as {
    session: { status: string; sessionID?: string }
    quote: string
    reference: { href: string }
    note: string
  }
  expect(draft.session).toEqual({ status: "available", sessionID: "ses_owner" })
  expect(draft.quote).toBe(selection)
  expect(draft.reference).toEqual(reference)
  expect(draft.note).toContain("Request a fix")
  expect(draft.note).not.toContain(contextCanary)
  expect(draft.note).toContain("[REDACTED]")
  expect(
    await rpc("prepareDraft", {
      sessionID: "ses_worker",
      threadID: thread.id,
      intent: "ask",
    }),
  ).toMatchObject({ session: { status: "available", sessionID: "ses_owner" } })
  fixture.repository.atomic((db) =>
    db.query("UPDATE runner_plans SET owner=? WHERE id=?").run("ses_worker", fixture.planID),
  )
  expect(
    await rpc("prepareDraft", {
      sessionID: "ses_worker",
      threadID: thread.id,
      intent: "ask",
    }),
  ).toMatchObject({ session: { status: "unavailable", reason: "session-unavailable" } })
  fixture.repository.atomic((db) =>
    db.query("UPDATE runner_plans SET owner=? WHERE id=?").run("ses_archived", fixture.planID),
  )
  expect(
    await rpc("prepareDraft", {
      sessionID: "ses_owner",
      threadID: thread.id,
      intent: "ask",
    }),
  ).toMatchObject({ session: { status: "unavailable", reason: "session-unavailable" } })

  const integrationID = crypto.randomUUID()
  const integrationStore = new CodeReviewIntegrationStore(fixture.repository)
  const targetStore = new CodeReviewIntegrationTargetStore(fixture.repository)
  const target = fixture.repository.atomic(
    (db) =>
      targetStore.createOrExtendIn(db, {
        projectID: "project",
        taskIDs: [fixture.taskID],
        branch: "feature/review",
        baseBranch: "main",
        baseRevision: comparison.identity.baseRevision!,
        expectedHead: comparison.identity.headRevision!,
        currentHead: comparison.identity.headRevision!,
        now: 1,
      }).target,
  )
  const integratedRecord = CodeReviewIntegrationSchema.parse({
    id: integrationID,
    target,
    taskID: fixture.taskID,
    planID: fixture.planID,
    attemptID: fixture.firstAttemptID,
    sourceBaseRevision: comparison.identity.baseRevision,
    sourceArtifactRevision: comparison.identity.headRevision,
    sourceWorkspaceID: fixture.workerWorkspace,
    targetBeforeRevision: comparison.identity.baseRevision,
    targetAfterRevision: comparison.identity.headRevision,
    landedCommits: [comparison.identity.headRevision],
    proofID: "proof:review-test",
    lineage: "proven",
    batch: null,
    createdAt: 1,
  })
  fixture.repository.atomic((db) =>
    integrationStore.recordIntegrationIn(db, integratedRecord, comparison.identity.comparisonID),
  )
  const readReview = await Effect.runPromise(
    tools
      .get("lz-read-review")!
      .execute({ threadID: thread.id }, { sessionID: "ses_owner", agent: "architect" }) as never,
  )
  const readOutput = JSON.parse(String((readReview as { content: string }).content))
  expect(readOutput.thread.anchor.excerpt).toBe(selection)
  expect(readOutput.comments).toHaveLength(2)
  expect(readOutput.reference).toEqual(reference)
  expect(readOutput.task.checks[0]).toMatchObject({
    id: "tests",
    command: "bun test",
  })
  expect(readOutput.task.objective).not.toContain(contextCanary)
  expect(readOutput.task.objective).toContain("[REDACTED]")
  expect(readOutput.navigation.integrations[0]).toMatchObject({
    taskID: fixture.taskID,
    integrations: [
      {
        integrationID,
        comparisonID: comparison.identity.comparisonID,
        baseRevision: comparison.identity.baseRevision,
        headRevision: comparison.identity.headRevision,
        location: { status: "located" },
      },
    ],
  })
  expect(JSON.stringify(readOutput)).not.toContain("abcdefghijklmnop")
  const durableJSON = fixture.repository.read((db) =>
    db
      .query<{ json: string }, [string]>(
        `SELECT result_json AS json FROM code_review_discussion_requests
         WHERE project_directory=?`,
      )
      .all(fixture.projectDirectory)
      .map((row) => row.json)
      .join("\n"),
  )
  expect(durableJSON).not.toContain("abcdefghijklmnop")
  await expect(
    Effect.runPromise(
      tools
        .get("lz-read-review")!
        .execute(
          { threadID: thread.id },
          { sessionID: "ses_owner", agent: "lazers-implementor" },
        ) as never,
    ),
  ).rejects.toThrow("restricted to Architect")

  const sameLocation = await rpc("locateThread", {
    sessionID: "ses_owner",
    threadID: thread.id,
    targetComparisonID: comparison.identity.comparisonID,
  })
  expect(sameLocation).toEqual({ status: "located", source, range: createInput.range })
  const later = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: fixture.secondAttemptID } as never,
    new AbortController().signal,
  )
  expect(
    await rpc("locateThread", {
      sessionID: "ses_owner",
      threadID: thread.id,
      targetComparisonID: later.identity.comparisonID,
    }),
  ).toEqual({ status: "outdated" })

  const original = fixture.repository.get(fixture.taskID)!
  const correctionID = crypto.randomUUID()
  fixture.repository.insert({
    schemaVersion: 1,
    id: correctionID,
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: original.provenance,
    proposal: { ...original.proposal, objective: original.proposal.objective },
  })
  fixture.repository.recordTaskCorrection(
    {
      taskID: correctionID,
      originalTaskID: fixture.taskID,
      requestID: "same-goal-correction",
      reason: "Reviewed as the same goal.",
    },
    { sessionID: "ses_owner", agent: "architect" },
  )
  const navigation = await rpc("linkCorrection", {
    sessionID: "ses_owner",
    threadID: thread.id,
    correctionTaskID: correctionID,
    requestID: "link-correction",
  })
  expect(navigation).toEqual(
    expect.objectContaining({ threadID: thread.id, correctionTaskID: correctionID }),
  )
  expect(store.thread(thread.id)?.revision).toBe(4)
  const correctionComparisonID = "e".repeat(64)
  const correctionComparison = CodeReviewComparisonSchema.parse({
    ...comparison,
    identity: {
      ...comparison.identity,
      comparisonID: correctionComparisonID,
      taskID: correctionID,
      planID: null,
      attemptID: null,
      mode: "task",
    },
    taskReference: fixture.repository.referenceFor(correctionID)!,
    taskTitle: original.proposal.objective,
    planContext: null,
  })
  const correctionIntegrationID = crypto.randomUUID()
  fixture.repository.atomic((db) => {
    db.query(
      `INSERT INTO code_review_comparisons(
         project_directory,comparison_id,task_id,plan_id,attempt_id,mode,identity_json,result_json,created_at
       ) VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      fixture.projectDirectory,
      correctionComparisonID,
      correctionID,
      null,
      null,
      "task",
      JSON.stringify(correctionComparison.identity),
      JSON.stringify(correctionComparison),
      2,
    )
    db.query(
      `INSERT INTO code_review_files(
         project_directory,comparison_id,side,path,mode,object_id,size,kind,status,changed,hunks,
         attribution_task_ids
       )
       SELECT project_directory,?,side,path,mode,object_id,size,kind,status,changed,hunks,
              attribution_task_ids
       FROM code_review_files WHERE project_directory=? AND comparison_id=?`,
    ).run(correctionComparisonID, fixture.projectDirectory, comparison.identity.comparisonID)
    const correctionTarget = targetStore.createOrExtendIn(db, {
      projectID: "project",
      taskIDs: [correctionID],
      branch: "feature/review",
      baseBranch: "main",
      baseRevision: comparison.identity.baseRevision!,
      expectedHead: comparison.identity.headRevision!,
      currentHead: comparison.identity.headRevision!,
      now: 2,
    }).target
    integrationStore.recordIntegrationIn(
      db,
      CodeReviewIntegrationSchema.parse({
        ...integratedRecord,
        id: correctionIntegrationID,
        target: correctionTarget,
        taskID: correctionID,
        attemptID: null,
        createdAt: 2,
      }),
      correctionComparisonID,
    )
  })
  const correctionRead = await Effect.runPromise(
    tools
      .get("lz-read-review")!
      .execute({ threadID: thread.id }, { sessionID: "ses_owner", agent: "architect" }) as never,
  )
  const correctionOutput = JSON.parse(String((correctionRead as { content: string }).content))
  expect(correctionOutput.navigation.correction).toMatchObject({
    status: "available",
    taskID: correctionID,
  })
  expect(correctionOutput.navigation.integrations[1]).toMatchObject({
    taskID: correctionID,
    integrations: [
      {
        integrationID: correctionIntegrationID,
        comparisonID: correctionComparisonID,
        location: { status: "located" },
      },
    ],
  })
  expect(
    fixture.repository.read(
      (db) =>
        db
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM task_corrections WHERE project_directory=?",
          )
          .get(fixture.projectDirectory)!.count,
    ),
  ).toBe(1)

  await expect(
    rpc("getThread", { sessionID: "ses_foreign", threadID: thread.id }),
  ).rejects.toThrow()
})

test("discussion streams expose paged thread anchors and comments under source authorization", async () => {
  expect(codeReviewThreadsRef.name).toBe(codeReviewThreadsSource.name)
  expect(codeReviewCommentsRef.name).toBe(codeReviewCommentsSource.name)
  expect(codeReviewCommentsRef.detail?.body).toBe("text")
  const fixture = makeCodeReviewFixture(resources)
  const { call: rpc } = register(fixture)
  const comparison = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: fixture.firstAttemptID } as never,
    new AbortController().signal,
  )
  const source = fixture.resolver.sourceIdentity(comparison, "head", "src/a.ts")
  const selection = "export const answer = 2"
  const thread = (await rpc("createThread", {
    sessionID: "ses_owner",
    source,
    range: { startLine: 1, endLine: 1, startCol: 0, endCol: selection.length },
    comment: "First note",
    requestID: "stream-thread",
  })) as { id: string }

  const context = {
    projectID: "project",
    projectDirectory: fixture.projectDirectory,
    projectIds: () => ["project"],
    assertRead: async () => {},
    read: <T>(run: (db: import("bun:sqlite").Database) => T) => fixture.repository.read(run),
  }
  const authorized = await codeReviewThreadsSource.authorize!(
    {
      scope: { kind: "project", sessionID: "ses_owner" },
      taskID: fixture.taskID,
      comparisonID: comparison.identity.comparisonID,
    } as never,
    context,
  )
  expect(authorized.projectDirectory).toBe(fixture.projectDirectory)

  const pool = readerPool(fixture.databasePath, { workers: 1 })
  pools.push(pool)
  const threads = openStream(pool, codeReviewThreadsSource, {
    filter: authorized,
    order: "created",
    window: 1,
    transport: "copy",
  })
  await threads.ready()
  expect(threads.items[0]?.thread_id).toBe(thread.id)
  expect((threads.items[0] as Record<string, unknown>).anchor).toMatchObject({
    source,
    excerpt: "export const answer = 2",
  })
  threads.close()

  const comments = openStream(pool, codeReviewCommentsSource, {
    filter: {
      scope: { kind: "session", sessionID: "ses_owner" },
      projectDirectory: fixture.projectDirectory,
      threadID: thread.id,
    } as never,
    order: "created",
    window: 1,
    transport: "copy",
  })
  await comments.ready()
  expect((comments.items[0] as Record<string, unknown>).body).toBe("First note")
  comments.close()
})
