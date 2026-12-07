import { insertTask } from "../../src/tasks/schedule/fixture.ts"
import { expect, test } from "bun:test"
import { Cause, Effect, Queue, Stream } from "effect"
import { mkdirSync } from "node:fs"
import { makeFixture, firstAttemptID } from "../trajectory/fixture.ts"
import type { HostMessageClient } from "../../src/core/host-messages.ts"
import { startHostSessionFold } from "../../src/host-sessions/fold.ts"
import type { HostSessionRecord, HostSessionSource } from "../../src/host-sessions/state.ts"
import { ensureNativeCallDisplaySchema } from "../../src/progress/native-call-display.ts"
import { startTranscriptMetaFold } from "../../src/transcript-meta/fold.ts"
import { ensureHostSessionStateSchema, writeHostSession } from "../../src/host-sessions/state.ts"
import { createFlowModel } from "../../src/radar/flow-model.ts"
import { assembleLive, type StreamRow } from "../../src/radar/live-view.ts"
import { sessionCallLines, sessionModel } from "../../src/radar/monitor-model.ts"
import { readFrame, type Columns } from "../../src/streams/frame.ts"
import { base64ToBytes } from "../../src/streams/gui.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import {
  radarFlowRefs,
  radarStepColumns,
  radarTranscriptColumns,
} from "../../src/streams/sources/radar-flow-ref.ts"
import {
  radarAssignmentColumns,
  radarNativeCallColumns,
  radarRefs,
} from "../../src/streams/sources/radar-ref.ts"
import { radarSessionColumns } from "../../src/streams/sources/host-sessions-ref.ts"
import "../../src/streams/sources/host-sessions.ts"
import "../../src/streams/sources/radar.ts"
import "../../src/streams/sources/radar-flow.ts"

type EventContext = NonNullable<Parameters<typeof startHostSessionFold>[4]>["events"]

function eventChannel() {
  const queues: Queue.Queue<unknown, Cause.Done>[] = []
  const context = {
    event: {
      subscribe: () => {
        const queue = Effect.runSync(Queue.unbounded<unknown, Cause.Done>())
        queues.push(queue)
        return Stream.fromQueue(queue)
      },
    },
  }
  return {
    context: context as NonNullable<EventContext>,
    get subscriptions() {
      return queues.length
    },
    async emit(event: unknown) {
      if (!queues.length) throw new Error("The native event stream is not attached")
      await Promise.all(queues.map((queue) => Effect.runPromise(Queue.offer(queue, event))))
    },
  }
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(5)
  expect(condition()).toBe(true)
}

function session(
  id: string,
  directory: string,
  patch: Partial<HostSessionRecord> = {},
): HostSessionRecord {
  return {
    id,
    projectID: "project",
    parentID: null,
    agent: "build",
    title: null,
    directory,
    archived: false,
    busy: true,
    outcome: null,
    model: { providerID: "openai", id: "gpt-6-luna", variant: "max" },
    tokensIn: 10,
    tokensOut: 2,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now(),
    ...patch,
  }
}

function hostSource(records: HostSessionRecord[], failedID?: string) {
  const sessions = new Map(records.map((record) => [record.id, record]))
  const calls = { get: [] as string[], list: 0 }
  const source: HostSessionSource = {
    async get(id) {
      calls.get.push(id)
      if (id === failedID)
        throw new Error("No live LAZERS location can provide native capabilities")
      return sessions.get(id) ?? null
    },
    async pending(id) {
      const record = sessions.get(id)
      return record
        ? {
            busy: record.busy,
            pendingInput: false,
            pendingPermissions: 0,
            pendingForms: 0,
            outcome: record.outcome,
          }
        : null
    },
    async list() {
      calls.list++
      return { records: [...sessions.values()] }
    },
  }
  return { source, sessions, calls }
}

function queueCount(fixture: ReturnType<typeof makeFixture>, table: string) {
  return fixture.repository.read(
    (db) => db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count,
  )
}

function queueFailure(fixture: ReturnType<typeof makeFixture>, table: string) {
  return fixture.repository.read((db) =>
    db
      .query<{ attempts: number; error: string; next_at: number }, []>(
        `SELECT attempts,error,next_at FROM ${table} WHERE error IS NOT NULL ORDER BY ref LIMIT 1`,
      )
      .get(),
  )
}

async function streamRows<C extends Columns>(
  streams: ReturnType<typeof createStreamsService>,
  source: string,
  columns: C,
  filter: Record<string, unknown>,
  order: string,
) {
  const frame = await streams.open({
    stream: crypto.randomUUID(),
    source,
    filter: { projectDirectory: "/ignored", ...filter },
    order,
    window: 40,
  })
  const bytes = base64ToBytes(frame.data)
  const decoded = readFrame(bytes.buffer, bytes.byteOffset, columns)
  return Array.from({ length: decoded.header.count }, (_, index) => decoded.row(index) as StreamRow)
}

test("a live provider takes over the shared host-session fold and recovers its parked queue", async () => {
  const fixture = makeFixture()
  const worktreeOne = `${fixture.directory}.worktrees/lz-289`
  const worktreeTwo = `${fixture.directory}.worktrees/lz-297`
  mkdirSync(worktreeOne, { recursive: true })
  mkdirSync(worktreeTwo, { recursive: true })
  const siblingTask = insertTask(fixture.repository, "second-worktree")
  const original = JSON.parse(fixture.store.plan(fixture.receipt.planID)!.body)
  const sibling = fixture.store.submit(
    {
      ...original,
      requestID: "second-worktree",
      nodes: [{ taskID: siblingTask, revision: 1 }],
      dependencies: [],
      integrationOrder: [siblingTask],
    },
    "ses-owner",
  )
  const secondAttemptID = crypto.randomUUID()
  fixture.repository.atomic((db) => {
    db.query(
      "UPDATE runner_attempts SET project_directory=?,session_id=?,state='running' WHERE id=?",
    ).run(fixture.directory, "ses-worktree-one", firstAttemptID)
    db.query("UPDATE runner_plans SET state='running' WHERE id=?").run(sibling.planID)
    db.query("UPDATE runner_nodes SET state='running' WHERE task_id=? AND plan_id=?").run(
      siblingTask,
      sibling.planID,
    )
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
              VALUES(?,?,?,?,1,'ses-worktree-two','msg-worktree-two',?,?,'{}','running',1)`,
    ).run(
      secondAttemptID,
      sibling.planID,
      fixture.directory,
      siblingTask,
      worktreeTwo,
      original.baseCommit,
    )
  })
  const firstEvents = eventChannel()
  const secondEvents = eventChannel()
  const first = hostSource([], "ses-worktree-one")
  const records = [
    session("ses-worktree-one", worktreeOne, { parentID: "ses-owner", busyAt: Date.now() }),
    session("ses-worktree-two", worktreeTwo, {
      parentID: "ses-worktree-one",
      model: { providerID: "anthropic", id: "claude-sonnet", variant: "high" },
    }),
    session("ses-unmanaged-helper", fixture.directory, {
      parentID: "ses-worktree-two",
      agent: "reviewer",
      model: { providerID: "openai", id: "gpt-6-sol", variant: "high" },
    }),
  ]
  const second = hostSource(records)
  let firstLease: ReturnType<typeof startHostSessionFold> | undefined
  let secondLease: ReturnType<typeof startHostSessionFold> | undefined
  let transcriptLease: ReturnType<typeof startTranscriptMetaFold> | undefined
  let pool: Awaited<ReturnType<typeof readerPool>> | undefined
  let streams: ReturnType<typeof createStreamsService> | undefined
  try {
    firstLease = startHostSessionFold(
      fixture.repository.path,
      fixture.directory,
      "project",
      first.source,
      {
        events: firstEvents.context,
        location: "/location/old-generation",
      },
    )
    await until(() => firstEvents.subscriptions > 0)
    firstLease.fold.hint({ type: "session.created", data: { sessionID: "ses-worktree-one" } })
    await firstLease.fold.settle()
    expect(queueFailure(fixture, "host_session_dirty")).toMatchObject({
      attempts: 1,
      error: "No live LAZERS location can provide native capabilities",
    })

    secondLease = startHostSessionFold(
      fixture.repository.path,
      fixture.directory,
      "project",
      second.source,
      {
        events: secondEvents.context,
        location: "/location/new-generation",
      },
    )
    await until(() => secondEvents.subscriptions > 0)
    firstLease.release()
    firstLease = undefined
    await secondLease.fold.resync()
    await secondLease.fold.settle()

    const stored = () =>
      fixture.repository.read((db) =>
        db
          .query<
            {
              session_id: string
              attempt_id: string | null
              parent_session_id: string | null
              directory: string | null
              busy: number
              route_provider: string | null
              route_model: string | null
            },
            [string]
          >(
            `SELECT session_id,attempt_id,parent_session_id,directory,busy,route_provider,route_model
             FROM host_session_state WHERE project_directory=? ORDER BY session_id`,
          )
          .all(fixture.directory),
      )
    expect(stored()).toEqual([
      {
        session_id: "ses-unmanaged-helper",
        attempt_id: null,
        parent_session_id: "ses-worktree-two",
        directory: fixture.directory,
        busy: 1,
        route_provider: "openai",
        route_model: "gpt-6-sol",
      },
      {
        session_id: "ses-worktree-one",
        attempt_id: firstAttemptID,
        parent_session_id: "ses-owner",
        directory: worktreeOne,
        busy: 1,
        route_provider: "openai",
        route_model: "gpt-6-luna",
      },
      {
        session_id: "ses-worktree-two",
        attempt_id: secondAttemptID,
        parent_session_id: "ses-worktree-one",
        directory: worktreeTwo,
        busy: 1,
        route_provider: "anthropic",
        route_model: "claude-sonnet",
      },
    ])
    expect(queueCount(fixture, "host_session_dirty")).toBe(0)
    expect(first.calls.get).toContain("ses-worktree-one")
    expect(second.calls.get).toContain("ses-worktree-one")

    second.sessions.set(
      "ses-worktree-two",
      session("ses-worktree-two", worktreeTwo, {
        parentID: "ses-worktree-one",
        model: { providerID: "anthropic", id: "claude-sonnet", variant: "high" },
        updatedAt: Date.now() + 10_000,
        tokensIn: 77,
      }),
    )
    await secondEvents.emit({
      id: "usage-after-failover",
      type: "session.usage.updated",
      data: { sessionID: "ses-worktree-two" },
    })
    await secondLease.fold.settle()
    expect(second.calls.get.filter((id) => id === "ses-worktree-two").length).toBeGreaterThan(1)
    expect(stored().find((row) => row.session_id === "ses-worktree-two")?.route_model).toBe(
      "claude-sonnet",
    )

    const modelMessages = new Map([
      [
        "ses-worktree-one",
        [
          {
            id: "model-after-failover",
            type: "assistant",
            time: { created: Date.now() - 1_000, completed: Date.now() - 500 },
            model: { providerID: "openai", id: "gpt-6-luna", variant: "max" },
            tokens: { input: 41, output: 7 },
            content: [{ type: "text", text: "never stored" }],
          },
        ],
      ],
    ])
    let transcriptReads = 0
    const transcriptClient = {
      message: {
        async list(input: { sessionID: string }) {
          transcriptReads++
          return {
            data: modelMessages.get(input.sessionID) ?? [],
            cursor: { next: null, previous: null },
          }
        },
      },
    } as unknown as HostMessageClient
    transcriptLease = startTranscriptMetaFold(
      fixture.repository.path,
      fixture.directory,
      transcriptClient,
      {
        events: secondEvents.context,
        location: "/location/new-generation",
        spacingMs: 0,
      },
    )
    await until(() => transcriptReads > 0)
    await transcriptLease.fold.settle()

    ensureNativeCallDisplaySchema(fixture.repository)
    fixture.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO native_tool_calls(project_directory,project_id,session_id,identity_kind,
             invocation_id,native_call_id,context_call_id,message_id,agent,tool,first_observed_at,
             last_observed_at,sources_json,event_ids_json,payload)
           VALUES(?,'project','ses-unmanaged-helper','native-call','helper-call','helper-call',
             'helper-call','helper-message','reviewer','Read',?,?, '[]','[]',
             '{"status":"succeeded","detail":"read src/helper.ts"}')`,
        )
        .run(fixture.directory, Date.now() - 1_000, Date.now()),
    )
    ensureHostSessionStateSchema(fixture.repository)
    pool = readerPool(fixture.repository.path, { workers: 1 })
    streams = createStreamsService({
      pool,
      changed: () => {},
      context: {
        projectID: "project",
        projectDirectory: fixture.directory,
        projectIds: (id) => [id],
        assertRead: async () => {},
        read: (run) => fixture.repository.read(run),
      },
    })
    const sessions = await streamRows(
      streams,
      radarRefs.sessions.name,
      radarSessionColumns,
      {
        scope: { kind: "project", sessionID: "ses-owner" },
      },
      "recent",
    )
    const assignments = await streamRows(
      streams,
      radarRefs.assignments.name,
      radarAssignmentColumns,
      { scope: { kind: "project", sessionID: "ses-owner" } },
      "recent",
    )
    const helperCalls = await streamRows(
      streams,
      radarRefs.nativeCalls.name,
      radarNativeCallColumns,
      {
        scope: { kind: "project", sessionID: "ses-owner" },
        sessionID: "ses-unmanaged-helper",
      },
      "recent",
    )
    const modelSteps = await streamRows(
      streams,
      radarFlowRefs.steps.name,
      radarStepColumns,
      { scope: { kind: "project", sessionID: "ses-owner" }, sessionID: "ses-worktree-one" },
      "recent",
    )
    const transcriptRows = await streamRows(
      streams,
      radarFlowRefs.transcripts.name,
      radarTranscriptColumns,
      {
        scope: { kind: "project", sessionID: "ses-owner" },
        sessionIDs: ["ses-worktree-one", "ses-worktree-two", "ses-unmanaged-helper"],
      },
      "key",
    )
    const live = assembleLive({
      scope: { kind: "project", sessionID: "ses-owner" },
      projectDirectory: fixture.directory,
      now: Date.now(),
      includeUnmanagedSessions: true,
      sessions,
      assignments,
      calls: new Map(),
      nativeCalls: new Map([["ses-unmanaged-helper", helperCalls]]),
      steps: new Map([["ses-worktree-one", modelSteps]]),
      phasesLoading: new Set(
        transcriptRows
          .filter((row) => row.read_state !== "available")
          .map((row) => String(row.session_id)),
      ),
    })
    expect(live.sessions.map((item) => item.sessionID).toSorted()).toEqual([
      "ses-unmanaged-helper",
      "ses-worktree-one",
      "ses-worktree-two",
    ])
    expect(sessionCallLines(live, "ses-unmanaged-helper")).toMatchObject([
      { tool: "Read", detail: "read src/helper.ts", status: "completed" },
    ])
    expect(createFlowModel(live, live.observedAt).feed).toContainEqual(
      expect.objectContaining({
        sessionID: "ses-unmanaged-helper",
        detail: "read read src/helper.ts",
      }),
    )
    expect(createFlowModel(live, live.observedAt).feed).toContainEqual(
      expect.objectContaining({
        sessionID: "ses-worktree-one",
        destName: "gpt-6-luna",
        detail: "request · 41 in · 7 out",
      }),
    )
    expect(
      sessionModel(
        live,
        live.sessions.find((item) => item.sessionID === "ses-worktree-one")!,
      ),
    ).toMatchObject({ model: "gpt-6-luna" })
    expect(assignments.map((row) => row.session_id).toSorted()).toEqual([
      "ses-worktree-one",
      "ses-worktree-two",
    ])
  } finally {
    streams?.dispose()
    await pool?.close()
    transcriptLease?.release()
    secondLease?.release()
    firstLease?.release()
    fixture.close()
  }
})

test("the transcript fold also rebinds its message client and delivers events from the new location", async () => {
  const fixture = makeFixture()
  const now = Date.now()
  ensureHostSessionStateSchema(fixture.repository)
  fixture.repository.atomic((db) =>
    writeHostSession(db, fixture.directory, "project", "ses-accepted", {
      id: "ses-accepted",
      projectID: "project",
      parentID: "ses-owner",
      agent: "build",
      title: null,
      directory: fixture.directory,
      archived: false,
      busy: false,
      outcome: null,
      model: null,
      tokensIn: 0,
      tokensOut: 0,
      tokensReasoning: 0,
      tokensCacheRead: 0,
      tokensCacheWrite: 0,
      createdAt: now - 10_000,
      updatedAt: now,
    }),
  )
  const firstEvents = eventChannel()
  const secondEvents = eventChannel()
  const calls = { first: 0, second: 0 }
  const firstClient = {
    message: {
      async list() {
        calls.first++
        throw new Error("No live LAZERS location can provide native capabilities")
      },
    },
  } as unknown as HostMessageClient
  const messages = [
    {
      id: "message-from-live-provider",
      type: "assistant",
      time: { created: now - 1_000, completed: now - 500 },
      model: { providerID: "openai", id: "gpt-6-luna", variant: "max" },
      tokens: { input: 41, output: 7 },
      content: [{ type: "text", text: "not stored" }],
    },
  ]
  const secondClient = {
    message: {
      async list() {
        calls.second++
        return { data: messages, cursor: { next: null, previous: null } }
      },
    },
  } as unknown as HostMessageClient
  let firstLease: ReturnType<typeof startTranscriptMetaFold> | undefined
  let secondLease: ReturnType<typeof startTranscriptMetaFold> | undefined
  try {
    firstLease = startTranscriptMetaFold(fixture.repository.path, fixture.directory, firstClient, {
      events: firstEvents.context,
      location: "/location/old-transcript-provider",
      spacingMs: 0,
    })
    await until(() => firstEvents.subscriptions > 0 && calls.first > 0)
    await firstLease.fold.settle()
    expect(queueFailure(fixture, "transcript_meta_dirty")).toMatchObject({
      attempts: 1,
      error: "No live LAZERS location can provide native capabilities",
    })

    secondLease = startTranscriptMetaFold(
      fixture.repository.path,
      fixture.directory,
      secondClient,
      {
        events: secondEvents.context,
        location: "/location/new-transcript-provider",
        spacingMs: 0,
      },
    )
    await until(() => secondEvents.subscriptions > 0 && calls.second > 0)
    firstLease.release()
    firstLease = undefined
    await secondLease.fold.settle()
    expect(queueCount(fixture, "transcript_meta_dirty")).toBe(0)

    messages.push({
      id: "message-after-rebind",
      type: "assistant",
      time: { created: now + 100, completed: now + 200 },
      model: { providerID: "anthropic", id: "claude-sonnet", variant: "high" },
      tokens: { input: 12, output: 3 },
      content: [],
    })
    await secondEvents.emit({
      id: "step-after-rebind",
      type: "session.step.ended",
      created: now + 1_000,
      data: { sessionID: "ses-accepted" },
    })
    await secondLease.fold.settle()
    const steps = fixture.repository.read((db) =>
      db
        .query<
          {
            message_id: string
            provider_id: string | null
            model_id: string | null
            input_tokens: number | null
            output_tokens: number | null
          },
          [string, string]
        >(
          `SELECT message_id,provider_id,model_id,input_tokens,output_tokens FROM transcript_steps
           WHERE project_directory=? AND session_id=? ORDER BY message_id`,
        )
        .all(fixture.directory, "ses-accepted"),
    )
    expect(steps).toEqual([
      {
        message_id: "message-after-rebind",
        provider_id: "anthropic",
        model_id: "claude-sonnet",
        input_tokens: 12,
        output_tokens: 3,
      },
      {
        message_id: "message-from-live-provider",
        provider_id: "openai",
        model_id: "gpt-6-luna",
        input_tokens: 41,
        output_tokens: 7,
      },
    ])
    expect(calls.first).toBeGreaterThan(0)
    expect(calls.second).toBeGreaterThan(1)
    expect(queueCount(fixture, "transcript_meta_dirty")).toBe(0)
  } finally {
    secondLease?.release()
    firstLease?.release()
    fixture.close()
  }
})
