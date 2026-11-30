import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { validProposal } from "../../test/proposal.ts"
import { schemaModules } from "../database-schema.ts"
import { openStream } from "../streams/client.ts"
import { readerPool } from "../streams/pool.ts"
import { findSource, type StreamContext } from "../streams/source.ts"
import { AUTOMATA_SOURCES, automataRefs } from "../streams/sources/automata-ref.ts"
import "../streams/sources/index.ts"
import { streamColumns } from "../streams/source.ts"
import { at, automataFixture, config, START } from "./automata.fixture.ts"
import { installAutomataSchema } from "./schema.ts"
import { automataToolOperations } from "./tool.ts"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const fixture = () => {
  const f = automataFixture()
  cleanups.push(() => f.close())
  return f
}
const NINE = at("2026-11-29T09:00:00Z")

test("competing processes claim one occurrence once", async () => {
  const f = fixture()
  const id = await f.create()
  const startAt = Date.now() + 1500
  const outputs = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "claim-process.fixture.ts"),
          f.path,
          f.project,
          String(NINE),
        ],
        { env: { ...process.env, START_AT: String(startAt) }, stdout: "pipe", stderr: "pipe" },
      )
      const [out, error, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      if (code !== 0) throw new Error(error)
      return JSON.parse(out) as string[]
    }),
  )
  expect(outputs.flat()).toHaveLength(1)
  expect(f.runs(id).map((run) => run.id)).toEqual(outputs.flat())
})

test("a database from before Automata gains the tables and keeps its rows", () => {
  const f = fixture()
  // The shape of an installed database at the previous release: no module, no tables, no triggers.
  f.repository.atomic((db) => {
    for (const name of ["plan", "node", "task", "planning", "renewal"])
      db.exec(`DROP TRIGGER automata_link_${name}`)
    for (const table of [...schemaModules.automata.tables].reverse()) db.exec(`DROP TABLE ${table}`)
    db.exec("DELETE FROM schema_modules WHERE module='automata'")
    db.exec(
      "INSERT INTO planning_plannings VALUES('old','p','/p','ses_old',NULL,'t','drafted',1,1,1,NULL)",
    )
  })
  installAutomataSchema(f.repository)
  installAutomataSchema(f.repository)
  const drift = f.repository.schemaDrift()
  expect(drift.missingTables.filter((table) => table.startsWith("automata"))).toEqual([])
  expect(drift.generationDrift.filter((entry) => entry.module === "automata")).toEqual([])
  expect(f.repository.read((db) => db.query("SELECT id FROM planning_plannings").all())).toEqual([
    { id: "old" },
  ])
})

test("a newer stored generation is refused rather than rewritten", () => {
  const f = fixture()
  f.repository.atomic((db) =>
    db.exec("UPDATE schema_modules SET generation=99 WHERE module='automata'"),
  )
  expect(() => installAutomataSchema(f.repository)).toThrow("generation 99")
})

test("a link trigger lost with a rebuilt table is installed again at the next start", () => {
  const f = fixture()
  f.repository.atomic((db) => db.exec("DROP TRIGGER automata_link_plan"))
  installAutomataSchema(f.repository)
  expect(
    f.repository.read((db) =>
      db.query("SELECT 1 FROM sqlite_master WHERE name='automata_link_plan'").get(),
    ),
  ).not.toBeNull()
})

async function architectRun(f: ReturnType<typeof fixture>) {
  const id = await f.create({ kind: "architect", prompt: "Investigate and plan." })
  f.clock.now = NINE
  await f.engine.tick()
  const run = f.runs(id)[0]!
  const task = (sessionID: string) =>
    f.repository.insert({
      schemaVersion: 1,
      id: crypto.randomUUID(),
      revision: 1,
      status: "submitted",
      createdAt: new Date(NINE).toISOString(),
      provenance: {
        projectID: "prj",
        projectDirectory: f.project,
        workspaceDirectory: f.project,
        sessionID,
        startingRevision: { kind: "unborn" },
      },
      proposal: validProposal(),
    })
  const plan = (sessionID: string, taskID: string, requestID: string) =>
    f.runner.submit(
      {
        requestID,
        objective: "Execute operational work and verify its outcome",
        baseCommit: "b".repeat(40),
        nodes: [{ taskID, revision: 1 as const }],
        dependencies: [],
        integrationOrder: [taskID],
        verification: validProposal().verification,
        acceptance: validProposal().acceptance,
      },
      sessionID,
    )
  return { id, run, task, plan }
}

test("what an Architect's session submits is linked, and a renewed session continues the lineage", async () => {
  const f = fixture()
  const { id, run, task, plan } = await architectRun(f)
  const other = task("ses_unrelated")
  const submitted = task(run.session_id)
  const first = plan(run.session_id, submitted.id, "first")
  f.repository.atomic((db) => {
    db.query(
      "INSERT INTO planning_plannings VALUES('draft','p',?,?,NULL,'Draft','drafted',1,1,1,NULL)",
    ).run(f.project, run.session_id)
    const columns = db
      .query<{ name: string; notnull: number; dflt_value: string | null; type: string }, []>(
        "PRAGMA table_info(runner_architect_renewals)",
      )
      .all()
    const given: Record<string, string | number> = {
      id: "renewal",
      anchor_plan_id: first.planID,
      project_directory: f.project,
      previous_session_id: run.session_id,
      successor_session_id: "ses_successor",
      state: "archiving",
    }
    const row = Object.fromEntries(
      columns
        .filter((column) => column.name in given || (column.notnull && column.dflt_value === null))
        .map((column) => [
          column.name,
          given[column.name] ?? (column.type === "INTEGER" ? 1 : "x"),
        ]),
    )
    db.query(
      `INSERT INTO runner_architect_renewals(${Object.keys(row).join(",")}) VALUES(${Object.keys(
        row,
      )
        .map(() => "?")
        .join(",")})`,
    ).run(...(Object.values(row) as (string | number)[]))
    db.exec("UPDATE runner_architect_renewals SET state='committed' WHERE id='renewal'")
  })
  const later = task("ses_successor")
  const second = plan("ses_successor", later.id, "second")
  const links = f.store.links(run.id)
  expect(links).toEqual([
    { kind: "session", target_id: run.session_id },
    { kind: "task", target_id: submitted.id },
    { kind: "plan", target_id: first.planID },
    { kind: "planning", target_id: "draft" },
    { kind: "session", target_id: "ses_successor" },
    { kind: "task", target_id: later.id },
    { kind: "plan", target_id: second.planID },
  ])
  expect(links.some((link) => link.target_id === other.id)).toBe(false)
  // The next Architect run is told what this one produced.
  f.host.finish(run.session_id, "succeeded", "Planned two fixes.")
  await f.engine.tick()
  f.clock.now = NINE + 24 * 60 * 60_000
  await f.engine.tick()
  const next = f.runs(id)[0]!
  const text = f.host.sessions.get(next.session_id)!.messages[0]!.text
  expect(text).toContain("Planned two fixes.")
  expect(text).toContain(`- plan ${first.planID}`)
})

function context(f: ReturnType<typeof fixture>, allowed = true): StreamContext {
  return {
    projectID: "prj",
    projectDirectory: f.project,
    projectIds: (id) => [id],
    assertRead: async () => {
      if (!allowed) throw new Error("Observation scope is unavailable")
    },
  }
}

async function rows(
  f: ReturnType<typeof fixture>,
  name: string,
  filter: Record<string, unknown>,
  order: string,
  window = 50,
) {
  const source = findSource(name)!
  const admitted = await source.authorize!(
    { sessionID: "ses_caller", ...filter } as never,
    context(f),
  )
  const pool = readerPool(f.path, { workers: 1 })
  cleanups.push(() => pool.close())
  const stream = openStream(pool, source, {
    filter: admitted as never,
    order,
    window,
    transport: "copy",
  })
  await stream.ready()
  const columns = Object.keys(streamColumns(source, window))
  const read = stream.items.map((row) =>
    Object.fromEntries(columns.map((column) => [column, (row as Record<string, unknown>)[column]])),
  )
  const after = stream.after
  stream.close()
  return { rows: read, after }
}

test("the panel's streams show configuration, history in pages, links and artifacts", async () => {
  const f = fixture()
  const { id, run, task } = await architectRun(f)
  const submitted = task(run.session_id)
  await automataToolOperations(f.store, () => NINE)(
    { mode: "save-artifact", limit: 20, name: "notes.md", content: "Notes", expectedRevision: 0 },
    run.session_id,
  )
  f.host.finish(run.session_id, "succeeded", "Planned.")
  await f.engine.tick()
  const listed = await rows(f, AUTOMATA_SOURCES.list, {}, "name")
  expect(listed.rows).toMatchObject([
    { id, name: "Dependency watch", state: "active", run_state: "succeeded" },
  ])
  const [detail] = (await rows(f, AUTOMATA_SOURCES.list, { id }, "name", 1)).rows
  expect(detail!.config).toEqual(
    config({ kind: "architect", prompt: "Investigate and plan." }) as never,
  )
  const [shown] = (
    await rows(f, AUTOMATA_SOURCES.runs, { automataID: id, runID: run.id }, "newest", 1)
  ).rows
  expect(shown).toMatchObject({
    result: "Planned.",
    prompt: "Investigate and plan.",
    tasks: 1,
    artifacts: 1,
  })
  const linked = await rows(f, AUTOMATA_SOURCES.links, { runID: run.id }, "created")
  const [held] = f.store.artifacts(id)
  expect(linked.rows.map((row) => [row.kind, row.target_id])).toEqual([
    ["artifact", held!.id],
    ["session", run.session_id],
    ["task", submitted.id],
  ])
  const artifacts = await rows(f, AUTOMATA_SOURCES.artifacts, { automataID: id }, "created")
  expect(artifacts.rows).toMatchObject([{ name: "notes.md", revision: 1, bytes: 5 }])
  const revision = await rows(
    f,
    AUTOMATA_SOURCES.revisions,
    { artifactID: artifacts.rows[0]!.id, revision: 1 },
    "newest",
    1,
  )
  expect(revision.rows[0]).toMatchObject({ text: "Notes", run_id: run.id })

  for (let day = 1; day <= 5; day++) {
    f.clock.now = NINE + day * 24 * 60 * 60_000
    await f.engine.tick()
    f.host.finish(f.runs(id)[0]!.session_id, "succeeded", `Day ${day}`)
    await f.engine.tick()
  }
  const page = await rows(f, AUTOMATA_SOURCES.runs, { automataID: id }, "newest", 3)
  expect(page.rows).toHaveLength(3)
  expect(page.after).toBe("more")
  expect(Object.keys(page.rows[0]!)).not.toContain("result")
  f.operations.setState({ id, state: "archived" })
  expect((await rows(f, AUTOMATA_SOURCES.list, {}, "name")).rows).toEqual([])
  expect((await rows(f, AUTOMATA_SOURCES.list, { archived: true }, "name")).rows).toHaveLength(1)
})

test("a stream reads only the service's own project, for an eligible session", async () => {
  const f = fixture()
  await f.create()
  for (const name of Object.values(AUTOMATA_SOURCES)) {
    const source = findSource(name)!
    await expect(
      Promise.resolve(source.authorize!({ sessionID: "x" } as never, context(f, false))),
    ).rejects.toThrow("unavailable")
    expect(
      await source.authorize!(
        { sessionID: "x", projectDirectory: "/elsewhere" } as never,
        context(f),
      ),
    ).toMatchObject({ projectDirectory: f.project })
  }
  expect(automataRefs.list.name).toBe(AUTOMATA_SOURCES.list)
})

test("any kind can use any location; a bad schedule, zone or prompt is refused", async () => {
  const f = fixture()
  const save = (change: Record<string, unknown>) =>
    f.operations.save({
      id: crypto.randomUUID(),
      expectedRevision: 0,
      config: { ...config(), ...change },
    })
  expect(await save({ timezone: "Nowhere/None" })).toMatchObject({ ok: false, refusal: "INVALID" })
  expect(await save({ prompt: "   " })).toMatchObject({ ok: false, refusal: "INVALID" })
  expect(f.store.nextDueAt()).toBeUndefined()
  for (const kind of ["artifact", "architect"])
    for (const location of [
      { kind: "project" },
      { kind: "directory", directory: f.project },
      { kind: "on-demand" },
    ])
      expect(await save({ kind, location })).toMatchObject({ ok: true, revision: 1 })
  expect(f.store.nextDueAt()).toBe(at("2026-11-29T09:00:00Z"))
  expect(START).toBeLessThan(NINE)
})
