import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createDashboardContext, dashboardTargetForRow } from "../../src/dashboard/context.ts"
import { openDecisionView } from "../../src/models/decision-store.ts"
import {
  modelBenchmarkSource,
  modelCatalogSource,
  modelContributorsSource,
  modelPointsSource,
  modelViewSource,
} from "../../src/streams/sources/models.ts"
import { radarSessionsSource } from "../../src/streams/sources/host-sessions.ts"
import { radarFlowRefs, RADAR_FLOW_SOURCES } from "../../src/streams/sources/radar-flow-ref.ts"
import { AUTOMATA_SOURCES, automataRefs } from "../../src/streams/sources/automata-ref.ts"
import { Streams } from "../../src/streams/contract.ts"
import { resolveOperatorScope } from "../../src/projects/operator-access.ts"
import { readFrame } from "../../src/streams/frame.ts"
import { base64ToBytes } from "../../src/streams/gui.ts"
import { readerPool, type ReaderPool } from "../../src/streams/pool.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import type { Columns } from "../../src/streams/frame.ts"
import type { SQLQueryBindings } from "bun:sqlite"
import { findSource, streamColumns, type StreamContext } from "../../src/streams/source.ts"
import { taskScheduleSource } from "../../src/streams/sources/tasks.ts"
import { taskScheduleRef } from "../../src/streams/sources/tasks-ref.ts"
import { radarJournalSource } from "../../src/streams/sources/radar.ts"
import {
  acquireCore,
  loadedProjectDirectories,
  loadedProjectProviderDirectories,
  subscribeCoreRegistry,
} from "../../src/core/registry.ts"

const directoryFor = (key: string) => `/registered/${key}`
let directory: string
let db: Database
let pool: ReaderPool
let repository: { path: string; read<T>(run: (database: Database) => T): T }

const sqliteType = (kind: string) =>
  kind === "text" || kind === "json" ? "TEXT" : kind === "float" ? "REAL" : "INTEGER"

function insertTasks(projectDirectory: string, prefix: string, count: number, offset = 0) {
  const names = Object.keys(taskScheduleSource.columns)
  const taskLabel = `${prefix} task ${offset}`
  const valuesByName: Record<string, SQLQueryBindings> = {
    task_id: "",
    project_directory: projectDirectory,
    sort_key: String(offset).padStart(4, "0"),
    reference: `${prefix}-${String(offset).padStart(3, "0")}`,
    title: taskLabel,
    objective: taskLabel,
    status: "submitted",
    bucket: "open",
    retired: 0,
    stale: 0,
    takeover: 0,
    seq: offset + 1,
    revision: offset + 1,
    created_at: "2026-12-01T00:00:00.000Z",
    session_id: `session-${prefix}`,
    wait_plan_ids: "[]",
    blocker_task_ids: "[]",
    dependency_count: 0,
    blocker_count: 0,
    wait_plans_count: 0,
    dependency_waiting: 0,
    decision: "none",
  }
  const values = names.map((name) => valuesByName[name] ?? null)
  const insert = db.query(
    `INSERT INTO task_schedule(${[...names, "search_text"].join(",")})
     VALUES(${[...names, "search_text"].map(() => "?").join(",")})`,
  )
  for (let index = 0; index < count; index++) {
    const sequence = offset + index
    const row = [...values]
    row[names.indexOf("task_id")] = `${prefix}-${String(sequence).padStart(3, "0")}`
    row[names.indexOf("sort_key")] = String(sequence).padStart(4, "0")
    row[names.indexOf("reference")] = `${prefix}-${String(sequence).padStart(3, "0")}`
    row[names.indexOf("title")] = `${prefix} task ${sequence}`
    row[names.indexOf("objective")] = `${prefix} task ${sequence}`
    row.push(`${prefix} task ${sequence}`.toLowerCase())
    insert.run(...row)
  }
}

function makeService() {
  const context: StreamContext = {
    projectID: "serving-project",
    projectDirectory: "/serving",
    projectIds: (id) => [id],
    assertRead: async () => {
      throw new Error("operator reads must not require a session")
    },
    read: (run) => repository.read(run),
  }
  const watchers = new Set<() => void>()
  const changed: [string, number][] = []
  const service = createStreamsService({
    pool,
    context,
    changed: (stream, sequence) => changed.push([stream, sequence]),
    resolveOperatorScope: (target) => resolveOperatorScope(repository, target, () => []),
    watchOperatorScope: (listener) => {
      watchers.add(listener)
      return () => watchers.delete(listener)
    },
  })
  return {
    service,
    changed,
    watchers,
    invalidate: () => {
      for (const listener of [...watchers]) listener()
    },
  }
}

function decode(
  frame: { data: string },
  window: number,
  source: { columns: Columns; detail?: Columns } = taskScheduleSource,
) {
  const bytes = base64ToBytes(frame.data)
  const columns = streamColumns(source, window)
  const view = readFrame(bytes.buffer, bytes.byteOffset, columns)
  return {
    header: view.header,
    rows: Array.from({ length: view.header.count }, (_, index) => view.row(index)),
  }
}

async function allRows(service: ReturnType<typeof makeService>["service"], stream: string) {
  let frame = await service.openOperator(
    { stream, source: taskScheduleSource.name, filter: {}, order: "schedule", window: 17 },
    { kind: "all" },
  )
  const rows = [...decode(frame, 17).rows]
  while (decode(frame, 17).header.after !== 0) {
    frame = await service.slide({ stream, delta: 17 })
    appendAfterLast(rows, decode(frame, 17).rows)
  }
  return rows
}

function appendAfterLast(rows: Record<string, unknown>[], next: Record<string, unknown>[]) {
  const previous = rows.at(-1)
  if (!previous) return rows.push(...next)
  const overlap = next.findIndex(
    (row) =>
      row.project_directory === previous.project_directory && row.task_id === previous.task_id,
  )
  rows.push(...next.slice(overlap < 0 ? 0 : overlap + 1))
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lazers-dashboard-access-"))
  const path = join(directory, "dashboard.sqlite")
  db = new Database(path, { strict: true })
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE lazers_projects(key TEXT, code TEXT, name TEXT, created_at TEXT);
    CREATE TABLE lazers_project_paths(key TEXT, path TEXT);
    CREATE TABLE task_schedule(
      ${Object.entries(taskScheduleSource.columns)
        .map(([name, kind]) => `${name} ${sqliteType(kind)}`)
        .join(",")},
      search_text TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE model_decision_views(
      id INTEGER PRIMARY KEY, project_directory TEXT NOT NULL, filter_key TEXT NOT NULL,
      request TEXT NOT NULL, state TEXT NOT NULL, identity TEXT, revision INTEGER,
      price_identity TEXT, snapshot_id TEXT, context TEXT, counts TEXT, summary TEXT,
      sources TEXT, benchmark TEXT, entry_count INTEGER NOT NULL DEFAULT 0,
      point_count INTEGER NOT NULL DEFAULT 0, benchmark_count INTEGER NOT NULL DEFAULT 0,
      produced_at INTEGER, last_read_at INTEGER NOT NULL, last_error TEXT,
      UNIQUE(project_directory, filter_key)
    );
    CREATE TABLE host_session_state(
      id INTEGER PRIMARY KEY, project_directory TEXT NOT NULL, session_id TEXT NOT NULL,
      role TEXT NOT NULL, agent TEXT, title TEXT, attempt_id TEXT, task_id TEXT,
      parent_session_id TEXT, directory TEXT, busy INTEGER NOT NULL, last_busy_at INTEGER,
      last_idle_at INTEGER, pending_input INTEGER NOT NULL, pending_permissions INTEGER NOT NULL,
      pending_forms INTEGER NOT NULL, outcome TEXT, archived INTEGER NOT NULL,
      route_provider TEXT, route_model TEXT, route_variant TEXT, tokens_in INTEGER,
      tokens_out INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
      tokens_cache_write INTEGER, created_at INTEGER, updated_at INTEGER NOT NULL,
      host_updated_at INTEGER NOT NULL
    );
    CREATE TABLE transcript_steps(
      id INTEGER PRIMARY KEY, project_directory TEXT NOT NULL, session_id TEXT NOT NULL,
      message_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider_id TEXT, model_id TEXT,
      variant TEXT, created_at INTEGER, streamed_at INTEGER, completed_at INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, error_type TEXT
    );
    CREATE TABLE transcript_sessions(
      id INTEGER PRIMARY KEY, project_directory TEXT NOT NULL, session_id TEXT NOT NULL,
      read_state TEXT NOT NULL, message_count INTEGER NOT NULL
    );
    CREATE TABLE automata_artifacts(
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL, automata_id TEXT NOT NULL,
      project_directory TEXT NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL,
      revision INTEGER NOT NULL, bytes INTEGER NOT NULL, task_id TEXT, run_id TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE task_references(
      project_directory TEXT NOT NULL, task_id TEXT NOT NULL, reference TEXT NOT NULL
    );
    CREATE TABLE task_events(
      id INTEGER PRIMARY KEY, project_directory TEXT NOT NULL, task_id TEXT NOT NULL,
      plan_id TEXT, event TEXT NOT NULL, at REAL NOT NULL, origin TEXT NOT NULL,
      payload TEXT, kind TEXT NOT NULL
    );
  `)
  repository = { path, read: (run) => run(db) }
  for (const [key, code] of [
    ["alpha", "AL"],
    ["beta", "BE"],
  ] as const) {
    db.query("INSERT INTO lazers_projects(key,code,name,created_at) VALUES(?,?,?,?)").run(
      key,
      code,
      key,
      "2026-01-01T00:00:00.000Z",
    )
    db.query("INSERT INTO lazers_project_paths(key,path) VALUES(?,?)").run(key, directoryFor(key))
    if (key === "alpha")
      db.query("INSERT INTO lazers_project_paths(key,path) VALUES(?,?)").run(
        key,
        directoryFor("alpha-wt"),
      )
    insertTasks(directoryFor(key), code, 50)
  }
  db.query(
    "UPDATE task_schedule SET plan_id='shared-plan' WHERE task_id IN ('AL-000','BE-000')",
  ).run()
  db.query(
    `INSERT INTO task_events
     (id,project_directory,task_id,plan_id,event,at,origin,kind)
     VALUES(?,?,?,?,?,?,?,'transition')`,
  ).run(1, directoryFor("alpha"), "AL-000", "shared-plan", "running", 1, "trn1")
  db.query(
    `INSERT INTO task_events
     (id,project_directory,task_id,plan_id,event,at,origin,kind)
     VALUES(?,?,?,?,?,?,?,'transition')`,
  ).run(2, directoryFor("beta"), "BE-000", "shared-plan", "running", 1, "trn2")
  insertTasks("/not-registered", "OUT", 4)
  pool = readerPool(path, { workers: 1 })
})

afterEach(async () => {
  await pool.close()
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

test("sessionless operator inventory and global task pages are registered-project bounded", async () => {
  const { service } = makeService()
  const scope = service.operatorScope()
  expect(scope.coverage.projects.map((project) => project.key)).toEqual(["alpha", "beta"])
  expect(scope.coverage.datastore.kind).toBe("lazers-plugin-database")
  const rows = await allRows(service, "all")
  expect(rows).toHaveLength(100)
  expect(rows.some((row) => row.project_directory === "/not-registered")).toBe(false)
  expect(rows.slice(0, 4).map((row) => row.project_directory)).toEqual([
    directoryFor("alpha"),
    directoryFor("beta"),
    directoryFor("alpha"),
    directoryFor("beta"),
  ])
  service.dispose()
})

test("Dashboard source and owner bindings use registered scope and the loaded row owner", async () => {
  const { service } = makeService()
  const routedLocations: string[] = []
  const client = {
    rpc: () => ({
      operatorScope: (
        { target }: { target?: { kind: "all" } | { kind: "project"; key: string } },
        options?: { location?: { directory: string } },
      ) => {
        if (options?.location) routedLocations.push(options.location.directory)
        return resolveOperatorScope(repository, target, () => [directoryFor("alpha")])
      },
      openOperator: (input: {
        stream: string
        source: string
        filter: unknown
        order: string
        window: number
        target: { kind: "all" } | { kind: "project"; key: string; directory?: string }
      }) => {
        const { target, ...request } = input
        return service.openOperator(request, target)
      },
      slide: (input: { stream: string; delta: number }) => service.slide(input),
      seek: (input: { stream: string; anchor: never }) => service.seek(input),
      read: (input: { stream: string }) => service.read(input),
      touch: (input: { stream: string }) => Promise.resolve(service.touch(input)),
      close: (input: { stream: string }) => Promise.resolve(service.close(input)),
    }),
  }
  const preferences = {
    split: 55,
    selected: "",
    detailOpen: false,
    detailSize: 0.4,
    flow: null,
  }
  const binding = createDashboardContext({
    client: () => client as never,
    signal: new AbortController().signal,
    preferences,
  })
  const scope = await binding.scope()
  const rows = await binding.sources.read({ kind: "all" }, taskScheduleRef, {
    filter: { project: "" },
    order: "schedule",
    window: 10,
  })
  expect(rows).toHaveLength(10)
  const target = binding.navigation.targetForRow(scope, rows[0]!)
  expect(target).toEqual({ kind: "project", key: "alpha", directory: directoryFor("alpha") })
  const activity = await binding.activity.read({ kind: "all" }, "AL-000", "shared-plan")
  expect(activity).toHaveLength(1)
  expect(activity[0]?.project_directory).toBe(directoryFor("alpha"))
  await binding.navigation.withOwner(target, (ownerClient, options) =>
    ownerClient.rpc(Streams).operatorScope({ target }, options),
  )
  expect(routedLocations).toEqual([directoryFor("alpha")])
  await expect(
    binding.navigation.withOwner(
      { kind: "project", key: "beta", directory: directoryFor("beta") },
      async () => {
        throw new Error("an unloaded project must not be routed")
      },
    ),
  ).rejects.toThrow("not loaded")
  binding.preferences.update({ selected: "selected-task" })
  expect(binding.preferences.value().selected).toBe("selected-task")
  expect(() => dashboardTargetForRow(scope, { project_directory: "/not-registered" })).toThrow(
    "outside the registered Dashboard scope",
  )
  service.dispose()
})

test("Dashboard owner commands reject a server replacement during scope resolution", async () => {
  let resolveScope!: (scope: ReturnType<typeof resolveOperatorScope>) => void
  const pendingScope = new Promise<ReturnType<typeof resolveOperatorScope>>((resolve) => {
    resolveScope = resolve
  })
  const clientA = {
    rpc: () => ({ operatorScope: () => pendingScope }),
  }
  const clientB = {
    rpc: () => ({ operatorScope: () => Promise.resolve({}) }),
  }
  let activeClient: object = clientA
  const binding = createDashboardContext({
    client: () => activeClient as never,
    signal: new AbortController().signal,
    preferences: { split: 55, selected: "", detailOpen: false, detailSize: 0.4, flow: null },
  })
  let commands = 0
  const request = binding.navigation.withOwner(
    { kind: "project", key: "alpha", directory: directoryFor("alpha") },
    async () => {
      commands++
    },
  )
  activeClient = clientB
  resolveScope(
    resolveOperatorScope(repository, { kind: "project", key: "alpha" }, () => [
      directoryFor("alpha"),
    ]),
  )
  await expect(request).rejects.toThrow("server connection changed")
  expect(commands).toBe(0)
})

test("Dashboard discards a delayed source result and releases its lease on the original connection", async () => {
  const { service } = makeService()
  const closedOn: string[] = []
  let releaseOpen!: () => void
  const delayed = new Promise<void>((resolve) => {
    releaseOpen = resolve
  })
  const clientA = {
    rpc: () => ({
      openOperator: async (input: Parameters<typeof service.openOperator>[0]) => {
        const frame = await service.openOperator(input, { kind: "all" })
        await delayed
        return frame
      },
      close: (input: { stream: string }) => {
        closedOn.push("original")
        return service.close(input)
      },
    }),
  }
  const clientB = {
    rpc: () => ({ close: () => closedOn.push("replacement") }),
  }
  let activeClient: object = clientA
  const binding = createDashboardContext({
    client: () => activeClient as never,
    signal: new AbortController().signal,
    preferences: { split: 55, selected: "", detailOpen: false, detailSize: 0.4, flow: null },
  })
  const read = binding.sources.read({ kind: "all" }, taskScheduleRef, {
    filter: { project: "" },
    order: "schedule",
    window: 1,
  })
  activeClient = clientB
  releaseOpen()
  try {
    await expect(read).rejects.toThrow("server connection changed")
    expect(closedOn).toEqual(["original"])
    expect(service.size).toBe(0)
  } finally {
    service.dispose()
  }
})

test("Dashboard discards scope resolved by a replaced connection", async () => {
  let complete!: (scope: ReturnType<typeof resolveOperatorScope>) => void
  const delayed = new Promise<ReturnType<typeof resolveOperatorScope>>((resolve) => {
    complete = resolve
  })
  let client = { rpc: () => ({ operatorScope: () => delayed }) }
  const binding = createDashboardContext({
    client: () => client as never,
    signal: new AbortController().signal,
    preferences: { split: 55, selected: "", detailOpen: false, detailSize: 0.4, flow: null },
  })
  const scope = binding.scope()
  client = {
    rpc: () => ({ operatorScope: () => Promise.resolve(resolveOperatorScope(repository)) }),
  }
  complete(resolveOperatorScope(repository))
  await expect(scope).rejects.toThrow("server connection changed")
  await expect(binding.scope()).resolves.toMatchObject({ target: { kind: "all" } })
})

test("operator Radar journal starts at the newest change across projects", async () => {
  db.exec(`CREATE TABLE recovery_progress_facts(
    change_id INTEGER PRIMARY KEY, project_directory TEXT, session_id TEXT, attempt_id TEXT,
    source_seq INTEGER, source_kind TEXT, change_kind TEXT, status TEXT, source_at INTEGER)`)
  const insert = db.query(
    "INSERT INTO recovery_progress_facts(change_id,project_directory) VALUES(?,?)",
  )
  for (let id = 1; id <= 41; id++) insert.run(id, directoryFor("alpha"))
  insert.run(42, directoryFor("beta"))
  insert.run(43, "/not-registered")
  const { service } = makeService()
  try {
    const frame = await service.openOperator(
      {
        stream: "journal",
        source: radarJournalSource.name,
        filter: {},
        order: "recent",
        window: 40,
      },
      { kind: "all" },
    )
    const { rows, header } = decode(frame, 40, radarJournalSource)
    expect(rows.map((row) => row.change_id)).toEqual(Array.from({ length: 40 }, (_, i) => 42 - i))
    expect(header.after).toBe("more")
  } finally {
    service.dispose()
  }
})

test("Dashboard routes an Automata link by target owner, not its stored run project", async () => {
  const scope = resolveOperatorScope(repository)
  const binding = createDashboardContext({
    client: () => ({}) as never,
    signal: new AbortController().signal,
    preferences: { split: 55, selected: "", detailOpen: false, detailSize: 0.4, flow: null },
  })
  const row = { project_directory: directoryFor("alpha"), owner_directory: directoryFor("beta") }
  expect(binding.navigation.targetForRow(scope, row).key).toBe("alpha")
  expect(binding.navigation.targetForLink(scope, row)).toEqual({
    kind: "project",
    key: "beta",
    directory: row.owner_directory,
  })
  expect(() =>
    binding.navigation.targetForLink(scope, { ...row, owner_directory: "/not-registered" }),
  ).toThrow("outside the registered Dashboard scope")
})

test("operator Models windows pick up matching views materialized after open", async () => {
  const { service } = makeService()
  const request = {
    filters: { persona: null, taskKind: null, period: { from: null, to: null } },
    basis: null,
    taskID: null,
  }
  const stream = "late-model-view"
  const catalog = "late-model-catalog"
  const catalogNames = Object.entries(modelCatalogSource.columns).filter(
    ([name]) => name !== "project_directory",
  )
  db.exec(`CREATE TABLE model_catalog_entries(
    ${catalogNames.map(([name, kind]) => `${name} ${sqliteType(kind)}`).join(",")}
  )`)
  try {
    const frame = await service.openOperator(
      {
        stream,
        source: modelViewSource.name,
        filter: { view: request },
        order: "key",
        window: 1,
      },
      { kind: "all" },
    )
    expect(decode(frame, 1, modelViewSource).rows).toHaveLength(0)
    const catalogFrame = await service.openOperator(
      {
        stream: catalog,
        source: modelCatalogSource.name,
        filter: { view: request },
        order: "rank",
        window: 1,
      },
      { kind: "all" },
    )
    expect(decode(catalogFrame, 1, modelCatalogSource).rows).toHaveLength(0)
    const view = openDecisionView(db, directoryFor("beta"), request, 10)
    const insertEntry = db.query("INSERT INTO model_catalog_entries(view_id,id,rank) VALUES(?,?,1)")
    insertEntry.run(view.id, 2)
    pool.revision(1, ["model_decision_views"])
    const next = await service.seek({ stream, anchor: "head" })
    expect(decode(next, 1, modelViewSource).rows.map((row) => row.project_directory)).toEqual([
      directoryFor("beta"),
    ])
    const entry = await service.seek({ stream: catalog, anchor: "head" })
    expect(decode(entry, 1, modelCatalogSource).rows.map((row) => row.project_directory)).toEqual([
      directoryFor("beta"),
    ])

    db.query("DELETE FROM model_catalog_entries WHERE view_id=?").run(view.id)
    db.query("DELETE FROM model_decision_views WHERE id=?").run(view.id)
    const other = openDecisionView(db, directoryFor("beta"), { ...request, basis: "aa" }, 11)
    expect(other.id).toBe(view.id)
    insertEntry.run(other.id, 3)
    pool.revision(2, ["model_decision_views"])
    expect(
      decode(await service.seek({ stream, anchor: "head" }), 1, modelViewSource).rows,
    ).toHaveLength(0)
    expect(
      decode(await service.seek({ stream: catalog, anchor: "head" }), 1, modelCatalogSource).rows,
    ).toHaveLength(0)
  } finally {
    service.dispose()
  }
})

test("operator Models reads only matching stored views, including unloaded registered checkouts", async () => {
  const request = {
    filters: { persona: null, taskKind: null, period: { from: null, to: null } },
    basis: null,
    taskID: null,
  }
  const filterKey = JSON.stringify([null, null, null, null, null, null])
  db.query(
    `INSERT INTO model_decision_views
     (id,project_directory,filter_key,request,state,entry_count,last_read_at)
     VALUES(?,?,?,?,?,?,?)`,
  ).run(1, directoryFor("alpha"), filterKey, JSON.stringify(request), "ready", 3, 10)
  const filter = { projectDirectory: "/untrusted", view: request }
  const authorized = await modelViewSource.authorize!(filter as never, {
    projectID: "serving-project",
    projectDirectory: "/serving",
    projectIds: (id) => [id],
    assertRead: async () => {
      throw new Error("operator reads must not require a session")
    },
    read: (run) => repository.read(run),
    operatorScope: resolveOperatorScope(repository, { kind: "all" }, () => []),
  })
  expect(authorized.operatorViewKey).toBe(filterKey)
  const { service } = makeService()
  const frame = await service.openOperator(
    {
      stream: "stored-models",
      source: modelViewSource.name,
      filter,
      order: "key",
      window: 1,
    },
    { kind: "all" },
  )
  const rows = decode(frame, 1, modelViewSource).rows
  expect(rows).toHaveLength(1)
  expect(rows[0]?.project_directory).toBe(directoryFor("alpha"))
  expect(rows[0]?.state).toBe("ready")
  expect(
    db
      .query<{ last_read_at: number }, [number]>(
        "SELECT last_read_at FROM model_decision_views WHERE id=?",
      )
      .get(1)?.last_read_at,
  ).toBe(10)
  service.close({ stream: "stored-models" })
  service.dispose()
})

test("operator Models view filters reject missing requests and discard forged internal selectors", async () => {
  const request = {
    filters: { persona: null, taskKind: null, period: { from: null, to: null } },
    basis: null,
    taskID: null,
  }
  const filterKey = JSON.stringify([null, null, null, null, null, null])
  db.query(
    `INSERT INTO model_decision_views
     (id,project_directory,filter_key,request,state,last_read_at)
     VALUES(?,?,?,?,?,?)`,
  ).run(1, directoryFor("alpha"), filterKey, JSON.stringify(request), "ready", 10)
  const context: StreamContext = {
    projectID: "serving-project",
    projectDirectory: "/serving",
    projectIds: (id) => [id],
    assertRead: async () => {
      throw new Error("operator reads must not require a session")
    },
    read: (run) => repository.read(run),
    operatorScope: resolveOperatorScope(repository, { kind: "all" }, () => []),
  }
  const sources = [
    { source: modelViewSource, extra: {} },
    { source: modelCatalogSource, extra: {} },
    { source: modelPointsSource, extra: {} },
    { source: modelContributorsSource, extra: { configurationID: "cfg" } },
    { source: modelBenchmarkSource, extra: {} },
  ] as const
  for (const { source, extra } of sources) {
    await expect(
      source.authorize!({ ...extra, projectDirectory: "/untrusted" } as never, context),
    ).rejects.toThrow()
    await expect(
      source.authorize!({ ...extra, projectDirectory: "/untrusted", view: {} } as never, context),
    ).rejects.toThrow()
    const authorized = (await source.authorize!(
      {
        ...extra,
        projectDirectory: "/untrusted",
        view: request,
        viewID: 999,
        viewIDs: [{ projectDirectory: "/not-registered", viewID: 999 }],
        operatorViewKey: "forged",
      } as never,
      context,
    )) as {
      projectDirectory: string
      projectDirectories?: readonly string[]
      viewID?: number
      viewIDs?: unknown
      operatorViewKey?: string
    }
    expect(authorized.projectDirectory).toBe("/serving")
    expect(authorized.projectDirectories).toEqual(context.operatorScope?.directories)
    expect(authorized.viewID).toBeUndefined()
    expect(authorized.viewIDs).toBeUndefined()
    expect(authorized.operatorViewKey).toBe(filterKey)
    const filtered = source.filter(authorized as never)
    expect(filtered.params).toContain(directoryFor("alpha"))
    expect(filtered.params).not.toContain("/not-registered")
    expect(filtered.params).not.toContain(999)
  }
})

test("operator checkout liveness follows exact registered capability providers", async () => {
  const acquire = (directory: string) =>
    acquireCore({
      key: `dashboard-provider:${repository.path}:${directoryFor("alpha")}`,
      projectDirectory: directoryFor("alpha"),
      databasePath: repository.path,
      directory,
      ctx: {},
      create: () => ({ core: {}, dispose: () => {} }),
    })
  const checkouts = () =>
    resolveOperatorScope(repository, { kind: "project", key: "alpha" }).coverage.projects[0]!
      .checkouts
  const root = acquire(directoryFor("alpha"))
  let participant: ReturnType<typeof acquire> | undefined
  let registryChanges = 0
  const unsubscribe = subscribeCoreRegistry(() => registryChanges++)
  try {
    expect(checkouts().map((checkout) => checkout.loaded)).toEqual([true, false])
    participant = acquire(directoryFor("alpha-wt"))
    expect(checkouts().map((checkout) => checkout.loaded)).toEqual([true, true])
    const beforeUnload = registryChanges
    await root.release()
    expect(registryChanges).toBeGreaterThan(beforeUnload)
    expect(loadedProjectDirectories(repository.path)).toContain(directoryFor("alpha"))
    expect(loadedProjectProviderDirectories(repository.path)).toEqual([directoryFor("alpha-wt")])
    expect(checkouts().map((checkout) => checkout.loaded)).toEqual([false, true])
  } finally {
    unsubscribe()
    await root.release()
    await participant?.release()
  }
  expect(loadedProjectProviderDirectories(repository.path)).toEqual([])
  expect(checkouts().map((checkout) => checkout.loaded)).toEqual([false, false])
})

test("operator Radar session rows are project-qualified and exclude unregistered locations", async () => {
  const insert = db.query(
    `INSERT INTO host_session_state
     (id,project_directory,session_id,role,busy,pending_input,pending_permissions,pending_forms,
      archived,updated_at,host_updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insert.run(1, directoryFor("alpha"), "alpha-session", "unmanaged", 0, 0, 0, 0, 0, 10, 10)
  insert.run(2, directoryFor("beta"), "beta-session", "unmanaged", 0, 0, 0, 0, 0, 10, 10)
  insert.run(3, "/not-registered", "outside-session", "unmanaged", 0, 0, 0, 0, 0, 10, 10)
  const { service } = makeService()
  const frame = await service.openOperator(
    {
      stream: "radar-sessions",
      source: radarSessionsSource.name,
      filter: { projectDirectory: "/untrusted" },
      order: "recent",
      window: 10,
    },
    { kind: "all" },
  )
  const rows = decode(frame, 10, radarSessionsSource).rows
  expect(rows.map((row) => row.project_directory).sort()).toEqual([
    directoryFor("alpha"),
    directoryFor("beta"),
  ])
  expect(rows.map((row) => row.session_id).sort()).toEqual(["alpha-session", "beta-session"])
  service.close({ stream: "radar-sessions" })
  service.dispose()
})

test("operator Radar flow reads are project-qualified across registered locations", async () => {
  for (const [id, projectDirectory] of [
    [1, directoryFor("alpha")],
    [2, directoryFor("beta")],
    [3, "/not-registered"],
  ] as const) {
    db.query(
      `INSERT INTO transcript_steps
       (id,project_directory,session_id,message_id,ordinal,model_id,completed_at)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(id, projectDirectory, "shared-session", `message-${id}`, id, "test-model", 10)
    db.query(
      `INSERT INTO transcript_sessions
       (id,project_directory,session_id,read_state,message_count) VALUES(?,?,?,?,?)`,
    ).run(id, projectDirectory, "shared-session", "available", id)
  }
  const { service } = makeService()
  const steps = await service.openOperator(
    {
      stream: "operator-flow-steps",
      source: RADAR_FLOW_SOURCES.steps,
      filter: {
        projectDirectory: "/untrusted",
        projectDirectories: ["/not-registered"],
        sessionID: "shared-session",
      },
      order: "recent",
      window: 10,
    },
    { kind: "all" },
  )
  const stepRows = decode(steps, 10, radarFlowRefs.steps).rows
  expect(stepRows.map((row) => row.project_directory).sort()).toEqual([
    directoryFor("alpha"),
    directoryFor("beta"),
  ])
  const transcripts = await service.openOperator(
    {
      stream: "operator-flow-transcripts",
      source: RADAR_FLOW_SOURCES.transcripts,
      filter: { projectDirectory: "/untrusted", sessionIDs: ["shared-session"] },
      order: "key",
      window: 10,
    },
    { kind: "all" },
  )
  const transcriptRows = decode(transcripts, 10, radarFlowRefs.transcripts).rows
  expect(transcriptRows.map((row) => row.project_directory).sort()).toEqual([
    directoryFor("alpha"),
    directoryFor("beta"),
  ])
  service.dispose()
})

test("ordinary Radar session reads cannot inject operator project directories", async () => {
  const context: StreamContext = {
    projectID: "serving-project",
    projectDirectory: "/serving",
    projectIds: (id) => [id],
    assertRead: async () => {},
    read: (run) => repository.read(run),
  }
  const sessions = await radarSessionsSource.authorize!(
    {
      projectDirectory: "/untrusted",
      projectDirectories: ["/not-registered"],
      scope: { kind: "project", sessionID: "eligible-session" },
    },
    context,
  )
  expect(sessions.projectDirectory).toBe("/serving")
  expect(
    (sessions as { projectDirectories?: readonly string[] }).projectDirectories,
  ).toBeUndefined()
  const flow = findSource(RADAR_FLOW_SOURCES.steps)!
  const steps = await flow.authorize!(
    {
      projectDirectory: "/untrusted",
      projectDirectories: ["/not-registered"],
      scope: { kind: "project", sessionID: "eligible-session" },
      sessionID: "selected-session",
    } as never,
    context,
  )
  expect((steps as { projectDirectory: string }).projectDirectory).toBe("/serving")
  expect((steps as { projectDirectories?: readonly string[] }).projectDirectories).toBeUndefined()
})

test("operator Automata artifact pages retain project-qualified keys beyond one window", async () => {
  const insert = db.query(
    `INSERT INTO automata_artifacts
     (seq,id,automata_id,project_directory,name,media_type,revision,bytes,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  )
  for (let index = 0; index < 26; index++) {
    insert.run(
      index * 2 + 1,
      `alpha-${index}`,
      "shared-automata",
      directoryFor("alpha"),
      `alpha artifact ${index}`,
      "text/plain",
      1,
      100,
      index,
    )
    insert.run(
      index * 2 + 2,
      `beta-${index}`,
      "shared-automata",
      directoryFor("beta"),
      `beta artifact ${index}`,
      "text/plain",
      1,
      100,
      index,
    )
  }
  const { service } = makeService()
  const stream = "operator-artifacts"
  let frame = await service.openOperator(
    {
      stream,
      source: AUTOMATA_SOURCES.artifacts,
      filter: { projectDirectory: "/untrusted", automataID: "shared-automata" },
      order: "created",
      window: 11,
    },
    { kind: "all" },
  )
  const rowsBySequence = new Map(
    decode(frame, 11, automataRefs.artifacts).rows.map((row) => [row.seq, row]),
  )
  while (decode(frame, 11, automataRefs.artifacts).header.after !== 0) {
    frame = await service.slide({ stream, delta: 11 })
    for (const row of decode(frame, 11, automataRefs.artifacts).rows)
      rowsBySequence.set(row.seq, row)
  }
  const rows = [...rowsBySequence.values()]
  expect(rows).toHaveLength(52)
  expect(new Set(rows.map((row) => row.seq)).size).toBe(52)
  expect(rows.slice(0, 26).every((row) => row.project_directory === directoryFor("alpha"))).toBe(
    true,
  )
  expect(rows.slice(26).every((row) => row.project_directory === directoryFor("beta"))).toBe(true)
  service.close({ stream })
  service.dispose()
})

test("selected and foreign registered targets are checked before source authorization", async () => {
  const { service } = makeService()
  const rows = await allRowsForProject(service)
  expect(rows).toHaveLength(50)
  expect(rows.every((row) => row.project_directory === directoryFor("alpha"))).toBe(true)
  await expect(
    service.openOperator(
      {
        stream: "foreign-checkout",
        source: taskScheduleSource.name,
        filter: {},
        order: "schedule",
        window: 10,
      },
      { kind: "project", key: "alpha", directory: "/not-registered" },
    ),
  ).rejects.toThrow("not registered")
  await expect(
    service.openOperator(
      {
        stream: "foreign-project",
        source: taskScheduleSource.name,
        filter: {},
        order: "schedule",
        window: 10,
      },
      { kind: "project", key: "gamma" },
    ),
  ).rejects.toThrow("not registered")
  expect(service.size).toBe(0)
  service.dispose()
})

test("registry changes revoke an operator window and replacement/disposal release its watcher", async () => {
  const { service, watchers, invalidate } = makeService()
  const input = {
    source: taskScheduleSource.name,
    filter: {},
    order: "schedule",
    window: 10,
  }
  await service.openOperator({ stream: "replace", ...input }, { kind: "all" })
  expect(watchers.size).toBe(1)
  await service.openOperator({ stream: "replace", ...input }, { kind: "all" })
  expect(watchers.size).toBe(1)
  db.query("INSERT INTO lazers_project_paths(key,path) VALUES(?,?)").run("alpha", "/alpha-new")
  invalidate()
  expect(service.touch({ stream: "replace" }).alive).toBe(false)
  expect(watchers.size).toBe(0)
  await service.openOperator({ stream: "dispose", ...input }, { kind: "project", key: "beta" })
  expect(watchers.size).toBe(1)
  service.dispose()
  expect(service.size).toBe(0)
  expect(watchers.size).toBe(0)
})

async function allRowsForProject(service: ReturnType<typeof makeService>["service"]) {
  const stream = "selected"
  let frame = await service.openOperator(
    { stream, source: taskScheduleSource.name, filter: {}, order: "schedule", window: 13 },
    { kind: "project", key: "alpha", directory: directoryFor("alpha") },
  )
  const rows = [...decode(frame, 13).rows]
  while (decode(frame, 13).header.after !== 0) {
    frame = await service.slide({ stream, delta: 13 })
    appendAfterLast(rows, decode(frame, 13).rows)
  }
  service.close({ stream })
  return rows
}
