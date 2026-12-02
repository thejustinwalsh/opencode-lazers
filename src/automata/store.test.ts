import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { keyedProposal, validProposal } from "../../test/proposal.ts"
import { schemaModules } from "../database-schema.ts"
import { RunnerStore } from "../runner/store.ts"
import { verificationTimeoutDefaults } from "../runner/verification-timeout.ts"
import { TaskRepository } from "../storage.ts"
import { taskSubmitter } from "../tools.ts"
import { openStream } from "../streams/client.ts"
import { readerPool } from "../streams/pool.ts"
import { findSource, type StreamContext } from "../streams/source.ts"
import { AUTOMATA_SOURCES, automataRefs } from "../streams/sources/automata-ref.ts"
import "../streams/sources/index.ts"
import { streamColumns } from "../streams/source.ts"
import { at, automataFixture, config, START } from "./automata.fixture.ts"
import { bytesOfHex } from "./content.ts"
import { installAutomataSchema } from "./schema.ts"
import { ARTIFACT_PIECE } from "./store.ts"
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

test("schedule handover keeps an earlier run and admits a due occurrence only once", async () => {
  const f = fixture()
  const id = await f.create()
  const prior = f.store.claimManual({ id, requestID: "previous", now: START })
  if (!("run" in prior)) throw Error("Expected the previous run")
  f.store.move(prior.run.id, "queued", "skipped", { ended_at: START })
  f.repository.atomic((db) => {
    db.exec("DROP TABLE automata_native_schedules")
    db.exec("UPDATE schema_modules SET generation=1 WHERE module='automata'")
  })
  installAutomataSchema(f.repository)
  const session = f.store.reserveNativeSchedule(id)
  expect(f.store.claimNativeDue(id, session, NINE)).toBeUndefined()
  f.store.setState(id, "paused", START)
  expect(f.store.adoptNativeSchedule(id, 1, "active", "aut_native")).toBe(false)
  f.store.setState(id, "active", START)
  expect(f.store.adoptNativeSchedule(id, 1, "active", "aut_native")).toBe(true)
  expect(f.store.nextDueAt()).toBeUndefined()
  expect(f.store.claimDue(NINE)).toEqual([])
  expect(f.store.claimNativeDue(id, "ses_unrelated", NINE)).toBeUndefined()
  expect(f.store.claimNativeDue(id, session, NINE)?.occurrence).toBe(`due:${NINE}`)
  expect(f.store.claimNativeDue(id, session, NINE)).toBeUndefined()
  expect(f.runs(id).map((run) => run.id)).toContain(prior.run.id)
  expect(f.runs(id)).toHaveLength(2)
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

test("an on-demand Architect submits through the registered task tool, and the folder waits for it", async () => {
  const f = fixture()
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["commit", "-q", "--allow-empty", "-m", "base"],
  ])
    expect(Bun.spawnSync(["git", "-C", f.project, ...args]).exitCode).toBe(0)
  const id = await f.create({ kind: "architect", location: { kind: "on-demand" } })
  f.clock.now = NINE
  await f.engine.tick()
  const run = f.runs(id)[0]!
  const scratch = f.store.location(run.id)!.directory
  // The tool as registered in the location OpenCode placed the session in.
  const directory = f.host.sessions.get(run.session_id)!.directory
  const submit = taskSubmitter(
    {
      location: { directory, project: { id: "prj", canonical: f.project, directory: f.project } },
    } as never,
    f.repository,
    verificationTimeoutDefaults({}),
  )
  const receipt = (await submit(keyedProposal("from-automata"), run.session_id)) as {
    status: string
    taskID: string
  }
  expect(receipt.status).toBe("submitted")
  expect(f.store.links(run.id)).toContainEqual({ kind: "task", target_id: receipt.taskID })
  f.host.finish(run.session_id, "succeeded", "Tasked.")
  await f.engine.tick()
  expect(f.runs(id)[0]).toMatchObject({ state: "succeeded" })
  // Its task is open: neither cleanup nor a requested delete removes the folder yet.
  expect(f.store.location(run.id)).toMatchObject({
    state: "active",
    reason: "Kept until the plan or task this run produced is finished.",
  })
  expect(await f.operations.discardLocation(run.id)).toEqual({ ok: true })
  expect(existsSync(scratch)).toBe(true)
  expect(f.store.location(run.id)!.state).toBe("discarding")
  const [link] = (await rows(f, AUTOMATA_SOURCES.links, { runID: run.id }, "created")).rows.filter(
    (row) => row.kind === "task",
  )
  expect(link).toMatchObject({
    owner_directory: f.project,
    owner_session: run.session_id,
    task_id: receipt.taskID,
  })
  f.repository.atomic((db) =>
    db.query("UPDATE task_schedule SET bucket='cancelled' WHERE task_id=?").run(receipt.taskID),
  )
  await f.engine.tick()
  expect(existsSync(scratch)).toBe(false)
  expect(f.store.location(run.id)!.state).toBe("removed")
}, 60_000)

test("links name the project that owns each target, whichever repository the run worked in", async () => {
  const f = fixture()
  const { run, plan } = await architectRun(f)
  const elsewhere = new TaskRepository(f.path, join(f.root, "elsewhere"))
  cleanups.push(() => elsewhere.close())
  const runner = new RunnerStore(elsewhere)
  const task = elsewhere.insert({
    schemaVersion: 1,
    id: crypto.randomUUID(),
    revision: 1,
    status: "submitted",
    createdAt: new Date(NINE).toISOString(),
    provenance: {
      projectID: "other",
      projectDirectory: join(f.root, "elsewhere"),
      workspaceDirectory: join(f.root, "elsewhere"),
      sessionID: run.session_id,
      startingRevision: { kind: "unborn" },
    },
    proposal: validProposal(),
  })
  const submitted = runner.submit(
    {
      requestID: "foreign",
      objective: "Execute operational work and verify its outcome",
      baseCommit: "b".repeat(40),
      nodes: [{ taskID: task.id, revision: 1 as const }],
      dependencies: [],
      integrationOrder: [task.id],
      verification: validProposal().verification,
      acceptance: validProposal().acceptance,
    },
    run.session_id,
  )
  void plan
  const linked = (await rows(f, AUTOMATA_SOURCES.links, { runID: run.id }, "created")).rows
  for (const kind of ["task", "plan"])
    expect(linked.find((row) => row.kind === kind)).toMatchObject({
      owner_directory: join(f.root, "elsewhere"),
      owner_session: run.session_id,
      task_id: task.id,
    })
  expect(linked.find((row) => row.kind === "plan")!.target_id).toBe(submitted.planID)
})

test("a binary artifact's exact bytes and a kept folder's files are read on demand", async () => {
  const f = fixture()
  const id = await f.create({ location: { kind: "on-demand" } })
  f.clock.now = NINE
  await f.engine.tick()
  const run = f.runs(id)[0]!
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
  const saved = await f.store.saveArtifact({
    run,
    sessionID: run.session_id,
    name: "chart.png",
    mediaType: "image/png",
    content: bytes,
    expectedRevision: 0,
    now: NINE,
  })
  if ("conflict" in saved) throw new Error("conflict")
  const content = await rows(
    f,
    AUTOMATA_SOURCES.content,
    { artifactID: saved.id, revision: 1 },
    "content",
    4,
  )
  expect(content.rows).toHaveLength(1)
  expect(bytesOfHex(String(content.rows[0]!.hex))).toEqual(bytes)
  // A large file is stored and read in pieces, from any of them on, and is the file's own bytes.
  const large = new Uint8Array(ARTIFACT_PIECE * 3 + 17).map((_, i) => i % 251)
  const path = join(f.root, "large.bin")
  writeFileSync(path, large)
  const kept = await f.store.saveArtifact({
    run,
    sessionID: run.session_id,
    name: "large.bin",
    mediaType: "application/octet-stream",
    content: { path },
    expectedRevision: 0,
    now: NINE,
  })
  if ("conflict" in kept) throw new Error("conflict")
  const page = async (from: number, window: number) =>
    rows(f, AUTOMATA_SOURCES.content, { artifactID: kept.id, revision: 1, from }, "content", window)
  const first = await page(0, 2)
  expect(first.after).toBe("more")
  const rest = await page(2, 4)
  const read = [...first.rows, ...rest.rows].map((row) => bytesOfHex(String(row.hex)))
  expect(read.map((piece) => piece.byteLength)).toEqual([
    ARTIFACT_PIECE,
    ARTIFACT_PIECE,
    ARTIFACT_PIECE,
    17,
  ])
  expect(Buffer.concat(read).equals(Buffer.from(large))).toBe(true)
  expect(f.store.artifact(id, "large.bin")).toMatchObject({ bytes: large.byteLength })
  for (let i = 0; i < 120; i++)
    writeFileSync(join(f.store.location(run.id)!.directory, `f${i}`), String(i))
  f.host.finish(run.session_id, "succeeded")
  await f.engine.tick()
  const [shown] = (
    await rows(f, AUTOMATA_SOURCES.runs, { automataID: id, runID: run.id }, "newest", 1)
  ).rows
  expect(shown).toMatchObject({
    location_state: "retained",
    location_reason: "120 files are not saved as artifacts.",
  })
  const files = await rows(f, AUTOMATA_SOURCES.files, { runID: run.id }, "found", 50)
  expect(files.rows).toHaveLength(50)
  expect(files.after).toBe("more")
})

describe("saving a large artifact", () => {
  const save = async (f: Awaited<ReturnType<typeof started>>, change: object = {}) => {
    const path = join(f.root, "large.bin")
    if (!existsSync(path)) writeFileSync(path, new Uint8Array(ARTIFACT_PIECE * 200).fill(7))
    const run = f.runs(f.id)[0]!
    return f.store.saveArtifact({
      run,
      sessionID: run.session_id,
      name: "large.bin",
      mediaType: "application/octet-stream",
      content: { path },
      expectedRevision: 0,
      now: NINE,
      ...change,
    })
  }
  const started = async () => {
    const f = fixture()
    const id = await f.create()
    f.clock.now = NINE
    await f.engine.tick()
    return Object.assign(f, { id })
  }
  const count = (f: ReturnType<typeof fixture>, table: string) =>
    f.repository.read(
      (db) => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n,
    )

  test("leaves the process to others, and shows nothing until it is whole", async () => {
    const f = await started()
    const seen: number[] = []
    let saved = false
    const others = (async () => {
      while (!saved) {
        // Another connection writes between the pieces.
        f.open().repository.atomic((db) => db.exec("UPDATE automata SET updated_at=updated_at+1"))
        if (f.store.artifact(f.id, "large.bin") === undefined)
          seen.push(count(f, "automata_artifact_chunks"))
        await Bun.sleep(1)
      }
    })()
    await save(f)
    saved = true
    await others
    expect(seen.some((pieces) => pieces > 0 && pieces < 200)).toBe(true)
    expect(f.store.artifact(f.id, "large.bin")).toMatchObject({ revision: 1 })
    expect(count(f, "automata_artifact_chunks")).toBe(200)
    expect(count(f, "automata_artifact_uploads")).toBe(0)
  })

  test("two at once keep one revision and its pieces only", async () => {
    const f = await started()
    const other = join(f.root, "other.bin")
    writeFileSync(other, new Uint8Array(ARTIFACT_PIECE * 3).fill(9))
    const results = await Promise.all([save(f), save(f, { content: { path: other } })])
    expect(results.filter((result) => "conflict" in result)).toEqual([{ conflict: 1 }])
    const { bytes } = f.store.artifacts(f.id)[0]!
    expect(count(f, "automata_artifact_chunks")).toBe(bytes / ARTIFACT_PIECE)
    expect(count(f, "automata_artifact_uploads")).toBe(0)
  })

  test("pieces a dead process left are dropped; a live save's are not", async () => {
    const f = await started()
    const gone = Bun.spawnSync([process.execPath, "-e", ""]).pid
    f.repository.atomic((db) => {
      for (const [content, pid] of [
        ["dead", gone],
        ["elsewhere", process.ppid],
      ] as const) {
        db.query("INSERT INTO automata_artifact_uploads VALUES(?,?)").run(content, pid)
        db.query("INSERT INTO automata_artifact_chunks(content_id,ord,content) VALUES(?,0,?)").run(
          content,
          new Uint8Array(1),
        )
      }
    })
    const saving = save(f)
    while (count(f, "automata_artifact_uploads") < 3) await Bun.sleep(0)
    await f.engine.tick()
    await saving
    expect(
      f.repository.read((db) =>
        db
          .query<{ content_id: string }, []>(
            "SELECT DISTINCT content_id FROM automata_artifact_chunks WHERE content_id IN ('dead','elsewhere')",
          )
          .all(),
      ),
    ).toEqual([{ content_id: "elsewhere" }])
    expect([...f.store.artifactContent(f.store.artifact(f.id, "large.bin")!.id, 1)]).toHaveLength(
      200,
    )
  })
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
  expect(revision.rows[0]).toMatchObject({ bytes: 5, run_id: run.id })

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
