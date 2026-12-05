import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { taskEventsProjection } from "../events/task-events-refresh.ts"
import { ensureHostSessionStateSchema } from "../host-sessions/state.ts"
import { startProjection } from "../projections/owner.ts"
import { meterRepository } from "../runner/read-meter.fixture.ts"
import { acquireReaderPool } from "../streams/pool.ts"
import {
  activityQueries,
  detailQueries,
  searchQueries,
  seedHostSessions,
} from "./detail-corpus-queries.ts"
import { detailCorpus, named } from "./detail.fixture.ts"
import { readActivityPayload, readCurrentActivity, readTaskDetail } from "./detail-read.ts"
import { getTaskDetail, poolRead, queryTaskPage } from "./stream-query.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const RECORDED = JSON.parse(
  readFileSync(new URL("./detail.recorded.json", import.meta.url), "utf8"),
) as Record<"get" | "search" | "activity", Record<string, unknown>>

const pacing = {
  startMs: 0,
  quiet: { sliceMs: 40, waitMs: 1 },
  busy: { sliceMs: 40, waitMs: 1 },
  retryMs: 60_000,
}

function withoutHandoff<T>(value: T): T {
  const copy = structuredClone(value) as unknown as T & {
    detail?: { execution?: { handoff?: unknown } }
    execution?: { handoff?: unknown }
  }
  if (copy.detail?.execution) delete copy.detail.execution.handoff
  if (copy.execution) delete copy.execution.handoff
  return copy
}

/** The corpus with its task events folded and its host sessions stored, and a reader pool. */
async function corpus() {
  const made = await detailCorpus()
  cleanups.push(() => made.close())
  const events = startProjection(
    made.f.repository.path,
    made.f.repository.projectDirectory,
    taskEventsProjection,
    { pacing },
  )
  cleanups.push(() => events.release())
  await events.owner.settle()
  ensureHostSessionStateSchema(made.f.repository)
  made.f.repository.atomic((db) => seedHostSessions(db, made))
  const lease = acquireReaderPool(made.f.repository.path)
  cleanups.push(() => lease.release())
  return { ...made, read: poolRead(lease.pool) }
}

test("tasks.detail, tasks.attempts and tasks.activity compose what Tasks.get returned, field for field", async () => {
  const made = await corpus()
  for (const [key, query] of Object.entries(detailQueries(made))) {
    const { taskID, sessionID, revision, classificationRevision } = query.input as {
      taskID: string
      sessionID?: string
      revision?: number
      classificationRevision?: number
    }
    const detail = await readTaskDetail(
      made.read,
      {
        project: made.f.repository.projectDirectory,
        taskID,
        ...(revision !== undefined ? { revision } : {}),
        ...(classificationRevision !== undefined ? { classificationRevision } : {}),
        ...(sessionID ? ("linked" in query ? { session: sessionID } : { creator: sessionID }) : {}),
      },
      { payloads: "all" },
    )
    expect({ key, detail: named(detail, made.names) }).toEqual({ key, detail: RECORDED.get[key] })
  }
})

test("the panel's detail carries the scope payloads; a History row reads its own when it opens", async () => {
  const made = await corpus()
  const project = made.f.repository.projectDirectory
  const detail = await readTaskDetail(
    made.read,
    { project, taskID: made.tasks.grind },
    { payloads: "scope" },
  )
  if (detail.status !== "found") throw new Error("not found")
  const full = RECORDED.get.grind as { activity: { event: string; payload: string }[] }
  const shown = named(detail, made.names) as { activity: { event: string; payload?: string }[] }
  expect(shown.activity.map((event) => event.event)).toEqual(
    full.activity.map((event) => event.event),
  )
  for (const event of shown.activity)
    if (event.event === "SCOPE_REPORTED" || event.event === "SCOPE_AMENDED")
      expect(event.payload).toBe(full.activity.find((item) => item.event === event.event)!.payload)
    else expect(event.payload).toBeUndefined()
  const verify = detail.activity!.find((event) => event.event === "REPAIR")!
  expect(
    await readActivityPayload(made.read, {
      project,
      taskID: made.tasks.grind,
      planID: detail.execution!.planID,
      id: verify.id,
    }),
  ).toBe(full.activity.find((event) => event.event === "REPAIR")!.payload)
})

test("tasks.currentActivity over stored host sessions shows what the host reads showed", async () => {
  const made = await corpus()
  for (const [key, input] of Object.entries(activityQueries(made))) {
    const shown = await readCurrentActivity(made.read, {
      project: made.f.repository.projectDirectory,
      ...(input.scope === "session" ? { session: input.sessionID } : {}),
      taskIDs: input.taskIDs,
    })
    expect({ key, shown: named(shown, made.names) }).toEqual({
      key,
      shown: RECORDED.activity[key],
    })
  }
})

test("lz-query-tasks search hits carry their matches from the stored search fields", async () => {
  const made = await corpus()
  for (const [key, query] of Object.entries(searchQueries)) {
    const {
      serverTime: _time,
      projectDirectory: _directory,
      ...page
    } = await queryTaskPage(made.f.repository, { limit: 100, state: "all", ...query })
    expect({ key, page: named(page, made.names) }).toEqual({ key, page: RECORDED.search[key] })
  }
})

test("idle: the detail, activity and search reads run no statement on the main connection and read no history", async () => {
  const made = await corpus()
  const project = made.f.repository.projectDirectory
  const meter = meterRepository(made.f.repository)
  try {
    for (const taskID of Object.values(made.tasks))
      await readTaskDetail(made.read, { project, taskID }, { payloads: "all" })
    await readCurrentActivity(made.read, { project, taskIDs: Object.values(made.tasks) })
    expect(meter.statements).toEqual([])
    // The tool's search: one readiness point read, no task body and no history.
    await queryTaskPage(made.f.repository, { limit: 100, state: "all", search: "grind" })
    expect(meter.of(/runner_transitions|runner_progress|FROM tasks\b/).rows).toBe(0)
    expect(meter.statements.length).toBeLessThanOrEqual(1)
  } finally {
    meter.stop()
  }
  // Nothing written meanwhile: the drains have nothing queued.
  made.f.repository.read((db) => {
    expect(db.query("SELECT COUNT(*) AS n FROM task_schedule_dirty").get()).toEqual({ n: 0 })
    expect(db.query("SELECT COUNT(*) AS n FROM task_events_dirty").get()).toEqual({ n: 0 })
  })
})

test("lz-get-task returns every field the old read returned, on the recorded corpus", async () => {
  const made = await corpus()
  for (const [key, query] of Object.entries(detailQueries(made))) {
    if ("linked" in query) continue
    const { sessionID, ...rest } = query.input as { sessionID?: string; taskID: string }
    const detail = await getTaskDetail(made.f.repository, {
      ...rest,
      ...(sessionID ? { creator: sessionID } : {}),
    })
    expect({ key, detail: withoutHandoff(named(detail, made.names)) }).toEqual({
      key,
      detail: RECORDED.get[key],
    })
  }
  const current = await getTaskDetail(made.f.repository, { taskID: made.tasks.grind })
  expect(current).toMatchObject({
    execution: {
      handoff: {
        binding: { phase: "implementation", sessionID: "ses_w2_grind" },
        nextDuty: { action: "observeWorker" },
      },
    },
  })
})

test("lz-list-tasks keeps its fields: the default page of lz-query-tasks, as recorded", async () => {
  const made = await corpus()
  const listed = (await queryTaskPage(made.f.repository, { limit: 100 })).tasks
  const recorded = (RECORDED.search.none as { tasks: unknown[] }).tasks
  expect(recorded).toEqual([])
  // Every field a summary carried is still carried (the regression this guards: count,
  // stateCounts, concern and waitingOnPlans once went missing).
  const grind = named(
    listed.find((task) => task.taskID === made.tasks.grind),
    made.names,
  ) as Record<string, unknown>
  const before = (RECORDED.search.objective as { tasks: Record<string, unknown>[] }).tasks[0]!
  expect(Object.keys(grind).toSorted()).toEqual(Object.keys(before).toSorted())
  const page = await queryTaskPage(made.f.repository, { limit: 100 })
  expect(page.count).toBeNumber()
  expect(page.stateCounts).toBeDefined()
})

test("takeover activity follows the plan's current owner after its first Architect is replaced", async () => {
  const made = await corpus()
  const project = made.f.repository.projectDirectory
  const actor = "ses_takeover_architect"
  made.f.repository.atomic((db) => {
    db.query("UPDATE runner_attempts SET session_id=?,policy=? WHERE task_id=? AND number=2").run(
      "lazers-takeover:fixture",
      JSON.stringify({ takeover: { architectSessionID: "ses_replaced_architect" } }),
      made.tasks.grind,
    )
    db.query(
      "UPDATE runner_plans SET owner=? WHERE id=(SELECT plan_id FROM runner_attempts WHERE task_id=? LIMIT 1)",
    ).run(actor, made.tasks.grind)
    db.query(
      `INSERT INTO host_session_state(project_directory,session_id,role,agent,directory,busy,pending_input,pending_permissions,pending_forms,archived,updated_at,host_updated_at)
      VALUES(?,?,'architect','architect',?,1,0,0,0,0,1,1)`,
    ).run(project, actor, project)
  })
  await made.owner.settle()
  const current = await readCurrentActivity(made.read, { project, taskIDs: [made.tasks.grind] })
  expect(current.activities[0]).toMatchObject({
    workerSessionID: actor,
    foreground: "active",
    unknownReason: null,
    archived: false,
  })
})
